import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const oxlint = join(here, "..", "..", "..", "node_modules", ".bin", "oxlint");
const dir = mkdtempSync(join(tmpdir(), "tape-ui-lint-"));
after(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(
  join(dir, ".oxlintrc.json"),
  JSON.stringify({ jsPlugins: [join(here, "tape-ui.mjs")], rules: { "tape-ui/prefer-components": "error" } }),
);

function lint(path, source) {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  const run = spawnSync(oxlint, ["-c", join(dir, ".oxlintrc.json"), "-f", "unix", file], { encoding: "utf8" });
  return run.stdout.split("\n").filter((line) => line.includes("tape-ui(prefer-components)"));
}

test("reports native controls and hand-rolled ARIA widgets in app code", () => {
  const found = lint(
    "src/views/Form.tsx",
    `export const Form = () => (
  <>
    <input type="checkbox" />
    <input type="radio" name="a" />
    <details><summary>More</summary></details>
    <div role="radiogroup" aria-label="Size" />
    <button type="button">Go</button>
    <select />
  </>
);
`,
  );
  const lines = found.map((l) => Number(l.split(":")[1])).sort((a, b) => a - b);
  assert.deepEqual(lines, [3, 4, 5, 5, 6, 7, 8], found.join("\n"));
  assert.match(found[0], /Checkbox .*Switch/);
});

test("allows a plain element handed to a component's render prop, hidden and file inputs", () => {
  const found = lint(
    "src/views/Row.tsx",
    `export const Row = ({ Item }) => (
  <>
    <Item render={<button type="button" />} />
    <input type="hidden" name="id" />
    <input type="file" />
  </>
);
`,
  );
  assert.deepEqual(found, []);
});

test("leaves the components in src/components/ui alone", () => {
  assert.deepEqual(lint("src/components/ui/checkbox.tsx", `export const C = () => <input type="checkbox" />;\n`), []);
});
