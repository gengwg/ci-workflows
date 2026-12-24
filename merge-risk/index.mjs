import { readFileSync } from "node:fs";
import { addLine, openFindings, parseRating, RESPONSE_FORMAT, riskLine, SYSTEM_PROMPT, userPrompt } from "./rate.mjs";

const { GITHUB_API_URL, GITHUB_GRAPHQL_URL, GITHUB_REPOSITORY, GITHUB_EVENT_PATH } = process.env;
const input = (name) => process.env[`INPUT_${name.toUpperCase()}`];
const { number, base, head } = JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")).pull_request;

// Rated states: "skipped" means the reviewer had nothing it reviews, such as
// an image-only change, and the diff can still be rated.
const FINISHED = ["complete", "skipped"];

// Errors here end up in a public comment, so they never quote what fetch or the
// JSON parser said: both can repeat a token or a response body.
async function request(what, url, { token, headers, body, method = body ? "POST" : "GET", as = "json" }) {
  let res, data;
  try {
    res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "merge-risk", ...headers },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    if (res.ok) data = await res[as]();
  } catch {
    throw new Error(`${what} could not be read`);
  }
  if (!res.ok) throw new Error(`${what} returned HTTP ${res.status}`);
  return data;
}

const github = (what, path, options) =>
  request(what, `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, { token: input("github_token"), ...options });

async function readThreads() {
  const [owner, repo] = GITHUB_REPOSITORY.split("/");
  const query = `query($owner:String!,$repo:String!,$number:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){
    reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved isOutdated path startLine line comments(first:1){nodes{author{login} body}}}}}}}`;
  const threads = [];
  let after = null;
  do {
    const { data, errors } = await request("the review threads", GITHUB_GRAPHQL_URL, {
      token: input("github_token"),
      body: { query, variables: { owner, repo, number, after } },
    });
    if (errors) throw new Error("the review threads query failed");
    const { nodes, pageInfo } = data.repository.pullRequest.reviewThreads;
    threads.push(...nodes);
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
  return threads;
}

async function askModel(diff, findings) {
  const { choices } = await request("the model's answer", input("llm_url"), {
    token: input("llm_auth_token"),
    body: {
      model: input("llm_model"),
      max_tokens: 1000,
      response_format: RESPONSE_FORMAT,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt(diff, findings) },
      ],
    },
  });
  const choice = choices?.[0];
  if (choice?.finish_reason !== "stop") throw new Error("the model did not finish its answer");
  return parseRating(choice.message?.content);
}

function readReview() {
  let review;
  try {
    review = JSON.parse(readFileSync(input("result_path"), "utf8"));
  } catch {
    throw new Error("the review result could not be read");
  }
  return review;
}

// Everything after the review is best effort: a problem here is shown as "not
// rated", never as a level and never as a failed check.
async function rate() {
  let open = [];
  try {
    const review = readReview();
    const findings = review.comments ?? [];
    // Without the threads, name at least what this run found.
    open = openFindings(findings, []);
    open = openFindings(findings, await readThreads());
    if (!FINISHED.includes(review.manifest?.terminal_state ?? review.status)) throw new Error("the review did not finish");
    const diff = await github("the diff", `/compare/${base.sha}...${head.sha}`, {
      headers: { accept: "application/vnd.github.diff" },
      as: "text",
    });
    return riskLine(await askModel(diff, findings), open);
  } catch (error) {
    console.log(`::warning::Merge risk not rated: ${error.message}`);
    return riskLine({ level: null, reason: error.message[0].toUpperCase() + error.message.slice(1) }, open);
  }
}

try {
  const line = await rate();
  console.log(line);
  const pull = await github("the pull request", `/pulls/${number}`);
  if (pull.head.sha === head.sha) {
    const path = `/issues/comments/${input("summary_comment_url").match(/#issuecomment-(\d+)$/)[1]}`;
    const comment = await github("the summary comment", path);
    await github("the summary comment update", path, { method: "PATCH", body: { body: addLine(comment.body, line) } });
  }
} catch (error) {
  console.log(`::warning::Merge risk not posted: ${error.message}`);
}
