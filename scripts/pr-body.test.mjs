import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { checkPrBody } from "./pr-body.mjs";

const body = (parts = {}) =>
  [
    parts.top ?? "Closes #12",
    "",
    "## Summary",
    "",
    parts.summary ?? "```diff\n+## not a heading inside a fence\n```",
    "",
    "## Evidence",
    "",
    parts.evidence ?? "- **Before:** fails\n  **After:** passes",
    "",
    "## Merge Danger",
    "",
    parts.danger ?? "**Door:** two-way\n\n**Blast Radius:** viewer",
    parts.tail ?? "",
  ].join("\n");

test("a body in the template's shape passes, with headings inside code fences ignored", () => {
  assert.deepEqual(checkPrBody(body()), []);
  assert.deepEqual(checkPrBody(body({ top: "" })), []);
  assert.deepEqual(checkPrBody(body({ evidence: "### Human steps (unverified)\n\n- record in Tape.app" })), []);
});

test("other ## sections are refused with where their content goes", () => {
  const [problem] = checkPrBody(body({ tail: "\n## Council review\n\nRounds: 4" }));
  assert.match(problem, /Remove `## Council review`.*Evidence/);
});

test("a body in its own shape lists every missing piece", () => {
  const problems = checkPrBody("Closes #90\n\n## What\n\nstuff\n\n## Proof\n\n115/115\n\n## Human steps (unverified)\n\n1. x");
  assert.match(problems[0], /Add `## Summary`, `## Evidence`, `## Merge Danger`/);
  assert.match(problems[1], /Remove `## What`, `## Proof`, `## Human steps \(unverified\)`/);
});

test("Door and Blast Radius are required under Merge Danger, filled in", () => {
  assert.equal(checkPrBody(body({ danger: "Risky." })).length, 2);
  assert.match(checkPrBody(body({ danger: "**Door:** <one-way or two-way>\n\n**Blast Radius:** ui" }))[0], /Door/);
  assert.match(checkPrBody(body({ danger: "**Door:** one-way\n\n**Blast Radius:** <one-word description>" }))[0], /Blast Radius/);
});

test("prose above Summary, empty sections and a wrong order are reported", () => {
  assert.match(checkPrBody(body({ top: "This PR adds a thing." }))[0], /above `## Summary`/);
  assert.match(checkPrBody(body({ evidence: "" }))[0], /Fill `## Evidence`/);
  const swapped = "## Evidence\n\nx\n\n## Summary\n\ny\n\n## Merge Danger\n\n**Door:** two-way\n\n**Blast Radius:** ci";
  assert.match(checkPrBody(swapped)[0], /Order the sections/);
});

test("the repository's PR template itself only fails on its placeholders", () => {
  const template = readFileSync(new URL("../.github/pull_request_template.md", import.meta.url), "utf8");
  const problems = checkPrBody(template);
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /Door[\s\S]*Blast Radius/);
});
