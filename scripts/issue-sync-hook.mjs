#!/usr/bin/env node
// Agent stop hook: before an agent ends its turn, check the open PR for the
// current branch: its description follows .github/pull_request_template.md
// (scripts/pr-body.mjs), it is linked to its GitHub issue, and the issue's status
// matches the PR. If not, send the agent back with the exact fix.
//
// Wired as a Stop hook in .claude/settings.json and .codex/hooks.json. Both read
// {"decision":"block","reason":"..."} on stdout as "continue with this prompt".
//
// PRs without an issue skip the issue checks: those speak up only when the PR title
// (`feat(#39): ...`) or branch name (`issue-39`) names an issue.
//
// Fails open: no PR, no `gh`, offline, any error -> exit 0 and stay silent.
//
// Manual run: node scripts/issue-sync-hook.mjs --pr 47 --print < /dev/null

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { checkPrBody } from "./pr-body.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

function readStdin() {
  try {
    const text = readFileSync(0, "utf8");
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function run(cmd, cmdArgs, cwd) {
  return execFileSync(cmd, cmdArgs, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
}

// `{owner}` and `{repo}` are filled in by gh from the checkout's repository.
function graphql(cwd, query, branch) {
  const vars = ["-F", "owner={owner}", "-F", "name={repo}", ...(branch === undefined ? [] : ["-f", `branch=${branch}`])];
  return JSON.parse(run("gh", ["api", "graphql", ...vars, "-f", `query=${query}`], cwd)).data.repository;
}

// Issue numbers the PR claims to work on. Only the title scope and branch name
// count; a body that merely mentions "#12" does not mean the PR resolves #12.
export function claimedIssues({ title = "", headRefName = "" }) {
  const found = new Set();
  for (const m of title.matchAll(/#(\d+)/g)) found.add(Number(m[1]));
  for (const m of headRefName.matchAll(/(?:^|[/_-])issues?[-_/]?(\d+)(?=$|[/_-])/gi)) found.add(Number(m[1]));
  return [...found];
}

// What the PR state says the issue status should be.
export function expectedStatus(pr) {
  return pr.isDraft ? "In progress" : "In review";
}

// Problems to report, given the PR and the issues it claims or links.
// `issues` maps number -> { kind: "Issue" | "PullRequest", state, status }.
export function findProblems(pr, issues) {
  const problems = [];
  const linked = new Set(pr.closingIssuesReferences.map((i) => i.number));
  const want = expectedStatus(pr);

  for (const n of claimedIssues(pr)) {
    const issue = issues[n];
    if (n === pr.number || !issue || issue.kind !== "Issue" || issue.state !== "OPEN" || linked.has(n)) continue;
    problems.push(
      `PR #${pr.number} names issue #${n} but is not linked to it, so merging will not close it. ` +
        `Add a line \`Closes #${n}\` to the PR description (\`gh pr edit ${pr.number} --body-file <file>\`). ` +
        `A number in the title does not link.`,
    );
  }

  for (const n of new Set([...claimedIssues(pr), ...linked])) {
    const issue = issues[n];
    if (n === pr.number || !issue || issue.kind !== "Issue" || issue.state !== "OPEN") continue;
    const current = issue.status ?? "no status";
    const behind = ["Backlog", "Todo", "no status"].includes(current) || (want === "In review" && current === "In progress");
    if (!behind) continue;
    problems.push(
      `Issue #${n} is "${current}" but PR #${pr.number} is ${pr.isDraft ? "a draft" : "open for review"}. ` +
        `Run: node scripts/issue-status.mjs ${n} "${want}"`,
    );
  }
  return problems;
}

function main() {
  const input = readStdin();
  if (input.stop_hook_active) return; // already sent back once this turn; don't loop
  const cwd = input.cwd || process.cwd();

  // One GitHub round trip on the common path: the open PR for this branch, its
  // linked issues with their status, and any issue the branch name claims.
  const prNumber = option("--pr");
  const branch = prNumber ? "" : run("git", ["branch", "--show-current"], cwd);
  if (!prNumber && (!branch || branch === "main" || branch === "master")) return;

  const issueField = (n) => `i${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { state status { name } } }`;
  const prFields = `number title body state isDraft headRefName
    closingIssuesReferences(first: 20) { nodes { number state status { name } } }`;
  const selectPr = prNumber
    ? `pullRequest(number: ${Number(prNumber)}) { ${prFields} }`
    : `pullRequests(headRefName: $branch, states: OPEN, first: 1) { nodes { ${prFields} } }`;
  const repo = graphql(
    cwd,
    `query($owner: String!, $name: String!${prNumber ? "" : ", $branch: String!"}) {
      repository(owner: $owner, name: $name) { ${selectPr} ${claimedIssues({ headRefName: branch }).map(issueField).join(" ")} }
    }`,
    prNumber ? undefined : branch,
  );

  const pr = prNumber ? repo.pullRequest : repo.pullRequests.nodes[0];
  if (!pr || pr.state !== "OPEN") return;
  pr.closingIssuesReferences = pr.closingIssuesReferences.nodes;

  const issues = {};
  const remember = (n, node) => node && (issues[n] = { kind: node.__typename ?? "Issue", state: node.state, status: node.status?.name });
  for (const node of pr.closingIssuesReferences) remember(node.number, node);
  for (const key of Object.keys(repo)) if (/^i\d+$/.test(key)) remember(Number(key.slice(1)), repo[key]);

  // A second round trip only when the title names an issue we haven't seen yet.
  const unseen = claimedIssues(pr).filter((n) => !(n in issues));
  if (unseen.length > 0) {
    const more = graphql(
      cwd,
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${unseen.map(issueField).join(" ")} } }`,
    );
    for (const n of unseen) remember(n, more[`i${n}`]);
  }

  const sections = [
    ["fix the PR description (AGENTS.md → PR descriptions)", checkPrBody(pr.body)],
    ["sync the GitHub issue (AGENTS.md → Issues and PRs)", findProblems(pr, issues)],
  ].filter(([, problems]) => problems.length > 0);
  if (sections.length === 0) return;

  const reason = sections
    .map(([what, problems]) => [`Before you finish, ${what} on PR #${pr.number}:`, ...problems.map((p) => `- ${p}`)].join("\n"))
    .join("\n\n");
  if (flag("--print")) console.log(reason);
  else console.log(JSON.stringify({ decision: "block", reason }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch {
    // fail open
  }
}
