#!/usr/bin/env node
// Set a GitHub issue's status (Backlog, Todo, In progress, In review, Done, ...).
//
//   node scripts/issue-status.mjs <issue> "<status>"
//   node scripts/issue-status.mjs 39 "In review"
//
// Issue statuses are a GitHub preview feature with no `gh` command yet, so this
// calls the `setIssueStatus` GraphQL mutation through `gh api`.

import { execFileSync } from "node:child_process";

function gh(args) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    console.error(String(error.stderr || error.message).trim());
    process.exit(1);
  }
}

function graphql(query, vars = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  return JSON.parse(gh(args)).data;
}

const [issueArg, ...statusWords] = process.argv.slice(2);
const wanted = statusWords.join(" ").trim();
const number = Number(String(issueArg ?? "").replace(/^#/, ""));
if (!Number.isInteger(number) || number <= 0 || !wanted) {
  console.error('usage: node scripts/issue-status.mjs <issue> "<status>"');
  process.exit(64);
}

const { owner, name } = JSON.parse(gh(["repo", "view", "--json", "owner,name"]));
const data = graphql(
  `
    query ($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        planningStatuses(first: 50) {
          nodes {
            id
            name
          }
        }
        issue(number: $number) {
          id
          status {
            name
          }
        }
      }
    }
  `,
  { owner: owner.login, name, number },
);

const repo = data.repository;
if (!repo.issue) {
  console.error(`#${number} is not an issue in ${owner.login}/${name}`);
  process.exit(1);
}
const statuses = repo.planningStatuses.nodes;
const status = statuses.find((s) => s.name.toLowerCase() === wanted.toLowerCase());
if (!status) {
  console.error(`Unknown status "${wanted}". Known: ${statuses.map((s) => s.name).join(", ")}`);
  process.exit(1);
}
if (repo.issue.status?.name === status.name) {
  console.log(`#${number} is already ${status.name}`);
  process.exit(0);
}

graphql(
  `
    mutation ($issueId: ID!, $statusId: ID!) {
      setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) {
        clientMutationId
      }
    }
  `,
  { issueId: repo.issue.id, statusId: status.id },
);
console.log(`#${number}: ${repo.issue.status?.name ?? "no status"} -> ${status.name}`);
