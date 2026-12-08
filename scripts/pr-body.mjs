#!/usr/bin/env node
// Checks a PR description against .github/pull_request_template.md:
// - `## Summary`, `## Evidence`, `## Merge Danger`, in that order, each with content, and no other `##` section;
// - `**Door:** one-way|two-way` and `**Blast Radius:** <word>` under Merge Danger;
// - nothing above Summary except lines that name an issue or PR (`Closes #12`).
//
// Used by the stop hook (scripts/issue-sync-hook.mjs) and by .github/workflows/pr-body.yml.
//
// Manual run: node scripts/pr-body.mjs --pr 99    (or: PR_BODY="..." node scripts/pr-body.mjs)

import { execFileSync } from "node:child_process";

export const SECTIONS = ["Summary", "Evidence", "Merge Danger"];

// Each line with whether it sits inside a fenced code block, so a `## ` in a diff or mermaid block isn't a heading.
function scan(body) {
  let fence = null;
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((text) => {
      const marker = text.match(/^\s*(`{3,}|~{3,})/)?.[1];
      const code = fence !== null || marker !== undefined;
      if (fence === null && marker) fence = marker;
      else if (fence !== null && marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return { text, code };
    });
}

// Problems with the body, each saying how to fix it. Empty when the body follows the template.
export function checkPrBody(body) {
  const lines = scan(body ?? "");
  const headings = [];
  lines.forEach(({ text, code }, at) => {
    const m = !code && text.match(/^##\s+(.+?)\s*#*\s*$/);
    if (m) headings.push({ name: m[1], at });
  });
  const names = headings.map((h) => h.name);
  const content = (name) => {
    const i = names.indexOf(name);
    return i < 0
      ? null
      : lines
          .slice(headings[i].at + 1, headings[i + 1]?.at ?? lines.length)
          .map((l) => l.text)
          .join("\n");
  };
  const problems = [];

  const missing = SECTIONS.filter((s) => !names.includes(s));
  if (missing.length) problems.push(`Add ${missing.map((s) => `\`## ${s}\``).join(", ")}.`);

  const extra = names.filter((n) => !SECTIONS.includes(n));
  if (extra.length) {
    problems.push(
      `Remove ${extra.map((n) => `\`## ${n}\``).join(", ")}: the only \`##\` sections are Summary, Evidence and Merge Danger. ` +
        "Proof and human steps go in Evidence; risks and assumptions in Merge Danger (as `###` or bold lines).",
    );
  }

  const order = names.filter((n) => SECTIONS.includes(n));
  if (!missing.length && order.join() !== SECTIONS.join())
    problems.push(`Order the sections Summary, Evidence, Merge Danger (now ${order.join(", ")}).`);

  const preamble = lines.slice(0, headings[0]?.at ?? lines.length).find(({ text }) => text.trim() && !/#\d+/.test(text));
  if (preamble)
    problems.push(`Move "${preamble.text.trim().slice(0, 60)}" into a section: only lines like \`Closes #12\` go above \`## Summary\`.`);

  for (const name of SECTIONS) {
    const text = content(name);
    if (text !== null && !text.trim()) problems.push(`Fill \`## ${name}\`; it is empty.`);
  }

  const danger = content("Merge Danger");
  if (danger !== null) {
    if (!/\*\*Door:\*\*\s*(one|two)-way\b/i.test(danger))
      problems.push("Under Merge Danger, write `**Door:** one-way` or `**Door:** two-way`.");
    if (!/\*\*Blast Radius:\*\*[ \t]*[^\s<]/i.test(danger)) problems.push("Under Merge Danger, write `**Blast Radius:** <one word>`.");
  }

  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const pr = args.includes("--pr") ? args[args.indexOf("--pr") + 1] : undefined;
  const body = pr
    ? execFileSync("gh", ["pr", "view", pr, "--json", "body", "-q", ".body"], { encoding: "utf8" })
    : (process.env.PR_BODY ?? "");
  const problems = checkPrBody(body);
  if (problems.length === 0) {
    console.log("The PR description follows .github/pull_request_template.md.");
    return;
  }
  console.log("The PR description doesn't follow .github/pull_request_template.md (AGENTS.md → PR descriptions):");
  for (const p of problems) console.log(`- ${p}`);
  process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
