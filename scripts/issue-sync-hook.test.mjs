import assert from "node:assert/strict";
import { test } from "node:test";

import { claimedIssues, findProblems } from "./issue-sync-hook.mjs";

const pr = (overrides = {}) => ({
  number: 48,
  title: "feat(#20): sign releases",
  headRefName: "t3/sign-releases",
  isDraft: false,
  closingIssuesReferences: [],
  ...overrides,
});
const issue = (status, overrides = {}) => ({ kind: "Issue", state: "OPEN", status, ...overrides });

test("claims issues from the title scope and an issue-N branch, not from other numbers", () => {
  assert.deepEqual(claimedIssues({ title: "feat(#20): x", headRefName: "t3/issue-39-ship" }), [20, 39]);
  assert.deepEqual(claimedIssues({ title: "fix: handle 404", headRefName: "t3/v2-tissue-3" }), []);
});

test("a PR without an issue is fine", () => {
  assert.deepEqual(findProblems(pr({ title: "refactor: tidy" }), {}), []);
});

test("an issue named in the title but not linked is reported with the fix", () => {
  const [linking, status] = findProblems(pr(), { 20: issue("Backlog") });
  assert.match(linking, /Closes #20/);
  assert.match(status, /issue-status\.mjs 20 "In review"/);
});

test("a linked issue whose status matches the PR is fine", () => {
  assert.deepEqual(findProblems(pr({ closingIssuesReferences: [{ number: 20 }] }), { 20: issue("In review") }), []);
  assert.deepEqual(findProblems(pr({ isDraft: true, closingIssuesReferences: [{ number: 20 }] }), { 20: issue("In progress") }), []);
});

test("a ready PR moves an In progress issue to In review; a draft does not", () => {
  const linked = { closingIssuesReferences: [{ number: 20 }] };
  assert.equal(findProblems(pr(linked), { 20: issue("In progress") }).length, 1);
  assert.deepEqual(findProblems(pr({ ...linked, isDraft: true }), { 20: issue("In review") }), []);
});

test("closed issues and numbers that are PRs are ignored", () => {
  assert.deepEqual(findProblems(pr(), { 20: issue("Done", { state: "CLOSED" }) }), []);
  assert.deepEqual(findProblems(pr(), { 20: { kind: "PullRequest", state: "OPEN" } }), []);
});
