import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

// Runs the action as the runner does, a separate process configured by env,
// against one local server standing in for both GitHub and the model.
const ENTRY = fileURLToPath(new URL("index.mjs", import.meta.url));
const servers = [];
after(() => servers.forEach((s) => s.close()));

const complete = (comments = []) => ({ status: "complete", manifest: { terminal_state: "complete" }, comments });
const answer = (level, reason = "Changes a parser") => ({
  choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ reason, level }) } }],
});

async function run({ result = complete(), llm = answer("low"), llmStatus = 200, headNow = "h1", threadPages = [[]], diffStatus = 200, patchStatus = 200, graphqlStatus = 200, llmToken = "llm-secret" } = {}) {
  const seen = { patched: null, llmRequest: null, diffPath: null };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (code, body) => { res.writeHead(code); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
    if (req.url === "/llm") {
      seen.llmRequest = { body: JSON.parse(raw), auth: req.headers.authorization };
      return send(llmStatus, llm);
    }
    if (req.url === "/graphql") {
      if (graphqlStatus !== 200) return send(graphqlStatus, {});
      const page = Number(JSON.parse(raw).variables.after ?? 0);
      const next = page + 1 < threadPages.length;
      return send(200, { data: { repository: { pullRequest: { reviewThreads: { nodes: threadPages[page], pageInfo: { hasNextPage: next, endCursor: String(page + 1) } } } } } });
    }
    if (req.url.startsWith("/repos/o/r/compare/")) {
      seen.diffPath = req.url;
      return send(diffStatus, "diff --git a/a.js b/a.js\n+x");
    }
    if (req.url === "/repos/o/r/pulls/7") return send(200, { head: { sha: headNow } });
    if (req.url === "/repos/o/r/issues/comments/55" && req.method === "GET") return send(200, { body: "<!-- ocr-summary -->\nReview complete" });
    if (req.url === "/repos/o/r/issues/comments/55" && req.method === "PATCH") {
      seen.patched = JSON.parse(raw).body;
      return send(patchStatus, {});
    }
    return send(404, {});
  });
  servers.push(server);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "merge-risk-"));
  writeFileSync(join(dir, "event.json"), JSON.stringify({ pull_request: { number: 7, base: { sha: "b1" }, head: { sha: "h1" } } }));
  if (result) writeFileSync(join(dir, "result.json"), typeof result === "string" ? result : JSON.stringify(result));
  const env = {
    PATH: process.env.PATH,
    GITHUB_API_URL: base,
    GITHUB_GRAPHQL_URL: `${base}/graphql`,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_EVENT_PATH: join(dir, "event.json"),
    INPUT_RESULT_PATH: join(dir, "result.json"),
    INPUT_SUMMARY_COMMENT_URL: "https://github.com/o/r/pull/7#issuecomment-55",
    INPUT_LLM_URL: `${base}/llm`,
    INPUT_LLM_MODEL: "m",
    INPUT_LLM_AUTH_TOKEN: llmToken,
    INPUT_GITHUB_TOKEN: "gh-secret",
  };
  const { code, out } = await new Promise((done) =>
    execFile(process.execPath, [ENTRY], { env }, (err, stdout, stderr) => done({ code: err ? err.code : 0, out: stdout + stderr })));
  return { ...seen, code, out };
}

test("writes the rating into the summary comment", async () => {
  const r = await run();
  assert.equal(r.code, 0, r.out);
  assert.equal(r.patched, "<!-- ocr-summary -->\n**Merge risk: low.** Changes a parser.\n\nReview complete");
  assert.equal(r.diffPath, "/repos/o/r/compare/b1...h1");
  assert.equal(r.llmRequest.auth, "Bearer llm-secret");
  assert.match(JSON.stringify(r.llmRequest.body.messages), /diff --git/);
});

test("rates a change with nothing for the reviewer to review", async () => {
  const r = await run({ result: { status: "skipped", comments: [] } });
  assert.match(r.patched, /Merge risk: low/);
});

test("an open finding on the second page of threads still raises the rating", async () => {
  const t = { isResolved: false, isOutdated: false, path: "a.js", startLine: null, line: 3, comments: { nodes: [{ author: { login: "github-actions" }, body: "<!-- ocr-1 -->\n![bug · high](u)\nx" }] } };
  const r = await run({ threadPages: [[], [t]] });
  assert.match(r.patched, /Merge risk: high\.\*\* .*1 high finding open/);
});

for (const [name, options] of [
  ["the review is partial", { result: { ...complete(), manifest: { terminal_state: "partial" } } }],
  ["the review result is missing", { result: null }],
  ["the review result is not JSON", { result: "oops" }],
  ["the diff cannot be fetched", { diffStatus: 406 }],
  ["the model call fails", { llmStatus: 500 }],
  ["the model's answer is unusable", { llm: answer("fine") }],
  ["the model's answer was cut off", { llm: { choices: [{ ...answer("low").choices[0], finish_reason: "length" }] } }],
]) {
  test(`says not rated, and stays green, when ${name}`, async () => {
    const r = await run(options);
    assert.equal(r.code, 0, r.out);
    assert.match(r.patched, /\*\*Merge risk: not rated\.\*\*/);
    assert.doesNotMatch(r.patched, /low|medium|high|critical/);
    assert.match(r.out, /::warning::/);
  });
}

test("still names open high findings when the model call fails", async () => {
  const r = await run({ llmStatus: 500, result: complete([{ path: "a.js", severity: "high", content: "x" }]) });
  assert.match(r.patched, /not rated\.\*\* .*1 high finding open/);
});

test("still names this run's high findings when the threads cannot be read", async () => {
  const r = await run({ graphqlStatus: 502, result: complete([{ path: "a.js", severity: "high", content: "x" }]) });
  assert.match(r.patched, /not rated\.\*\* .*1 high finding open/);
});

test("leaves the comment alone when a newer push replaced the reviewed commit", async () => {
  const r = await run({ headNow: "h2" });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.patched, null);
});

test("stays green when the comment cannot be updated", async () => {
  const r = await run({ patchStatus: 422 });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /::warning::/);
});

test("never prints or posts a token", async () => {
  for (const options of [
    {},
    { llmStatus: 401, llm: "bad key llm-secret" },
    { llm: "bad key llm-secret" }, // a JSON parse error quotes the text
    { llmToken: "llm-secret\nx" }, // an invalid header error quotes the header
  ]) {
    const r = await run(options);
    assert.match(r.patched, /Merge risk/);
    assert.doesNotMatch(r.out + r.patched, /llm-secret|gh-secret/);
  }
});
