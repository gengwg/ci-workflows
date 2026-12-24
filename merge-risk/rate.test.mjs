import assert from "node:assert/strict";
import { test } from "node:test";
import { addLine, openFindings, parseRating, riskLine } from "./rate.mjs";

const finding = (severity, over = {}) => ({ path: "a.js", start_line: 10, end_line: 12, severity, ...over });
const thread = (severity, over = {}) => ({
  isResolved: false,
  isOutdated: false,
  path: "a.js",
  startLine: 10,
  line: 12,
  comments: {
    nodes: [{
      author: { login: "github-actions" },
      body: `<!-- ocr-1-1-abc -->\n![bug · ${severity}](https://img.shields.io/badge/bug-${severity}-red)\nText`,
    }],
  },
  ...over,
});
const rating = (level, reason = "Changes a parser") => ({ level, reason });

test("an open high finding raises a low rating to high", () => {
  assert.equal(riskLine(rating("low"), ["high"]), "**Merge risk: high.** Changes a parser; 1 high finding open.");
});

test("an open critical finding raises the rating to critical", () => {
  assert.match(riskLine(rating("medium"), ["high", "critical", "high"]), /^\*\*Merge risk: critical\.\*\* .*; 1 critical and 2 high findings open\.$/);
});

test("medium and low findings do not change the rating", () => {
  assert.equal(riskLine(rating("low"), ["medium", "low"]), "**Merge risk: low.** Changes a parser.");
});

test("findings never lower the rating", () => {
  assert.match(riskLine(rating("critical"), ["high"]), /^\*\*Merge risk: critical\./);
});

test("the model's reason cannot add markup, links, mentions or lines", () => {
  const line = riskLine(rating("low", "ok\n\n# Hi <img src=x> [x](https://e.example) @octocat www.e.example `c`"), []);
  assert.ok(!line.includes("\n"));
  assert.doesNotMatch(line, /(^|[^\\])[<>[\]`#]/);
  assert.doesNotMatch(line, /@octocat|https:\/\/|www\./);
});

test("a long reason is cut at a word", () => {
  const line = riskLine(rating("low", "word ".repeat(200)), ["high"]);
  assert.ok(line.length < 260);
  assert.match(line, /word…; 1 high finding open\.$/);
  assert.match(riskLine(rating("low", "word ".repeat(200)), []), /word…$/);
});

test("an earlier finding missing from this run stays open through its thread", () => {
  assert.deepEqual(openFindings([], [thread("high")]), ["high"]);
});

test("a finding and its own thread count once", () => {
  assert.deepEqual(openFindings([finding("high")], [thread("high")]), ["high"]);
});

test("resolved and outdated threads are not open", () => {
  assert.deepEqual(openFindings([], [thread("high", { isResolved: true }), thread("high", { isOutdated: true, line: null })]), []);
});

test("a finding the reviewer raises again stays dismissed once its thread is resolved", () => {
  assert.deepEqual(openFindings([finding("high")], [thread("high", { isResolved: true })]), []);
});

test("a resolved thread does not dismiss a worse, distant or changed finding", () => {
  const resolved = { isResolved: true };
  assert.deepEqual(openFindings([finding("critical")], [thread("high", resolved)]), ["critical"]);
  assert.deepEqual(openFindings([finding("high", { start_line: 40, end_line: 41 })], [thread("high", resolved)]), ["high"]);
  assert.deepEqual(openFindings([finding("high", { path: "b.js" })], [thread("high", resolved)]), ["high"]);
  assert.deepEqual(openFindings([finding("high")], [thread("high", { ...resolved, isOutdated: true, line: null })]), ["high"]);
});

test("a finding without line numbers is open", () => {
  assert.deepEqual(openFindings([{ path: "a.js", severity: "high" }], [thread("high", { isResolved: true })]), ["high"]);
});

test("threads from people are not findings", () => {
  const human = thread("critical");
  human.comments.nodes[0].author.login = "octocat";
  assert.deepEqual(openFindings([], [human, thread("high", { comments: { nodes: [{ author: null, body: "" }] } })]), []);
});

test("parseRating accepts only a known level with a reason", () => {
  assert.deepEqual(parseRating('{"reason":"Docs only","level":"low"}'), { reason: "Docs only", level: "low" });
  for (const bad of ["", "low", "null", "{}", '{"level":"none","reason":"x"}', '{"level":"low","reason":" "}', '{"level":"low"}', undefined]) {
    assert.throws(() => parseRating(bad), /unusable answer/);
  }
});

test("the line goes below the summary markers, and a second run replaces it", () => {
  const body = "<!-- ocr-summary -->\n<!-- ocr-summary-run:1-1 -->\n**OpenCodeReview** found 1";
  const once = addLine(body, "**Merge risk: low.** A.");
  assert.equal(once, "<!-- ocr-summary -->\n<!-- ocr-summary-run:1-1 -->\n**Merge risk: low.** A.\n\n**OpenCodeReview** found 1");
  assert.equal(addLine(once, "**Merge risk: high.** B."), once.replace("low.** A.", "high.** B."));
});
