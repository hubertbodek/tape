#!/usr/bin/env node
// Tape's version lives in the root package.json. This script copies it into every other file that
// carries one and checks that they agree. build.sh reads it for Info.plist and the MCP server reads
// apps/daemon/package.json, so neither is listed here.
//
//   node scripts/version.mts                 print the version
//   node scripts/version.mts set <x.y.z>     write it into every file below
//   node scripts/version.mts check [v<tag>]  exit 1 unless every file has it; with a tag, also unless
//                                           the tag is v<version> and CHANGELOG.md has its section
//   node scripts/version.mts notes [label]   print CHANGELOG.md's section for label (default: the version)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

// Three numbers, no leading zeros, each at most 65535, not all zero: Chrome's manifest rules,
// and CFBundleShortVersionString takes nothing else either.
const valid = (v: string) =>
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) && v !== "0.0.0" && v.split(".").every((n) => Number(n) <= 65535);
// A top-level "version" key, as bun and oxfmt write it (two-space indent): what `set` replaces.
const TOP_LEVEL = /^ {2}"version": "([^"]*)"/m;
const FILES = [
  "package.json",
  "apps/daemon/package.json",
  "apps/extension/package.json",
  "apps/macos/package.json",
  "apps/ui/package.json",
  "apps/extension/manifest.json",
];
const WORKSPACES = ["apps/daemon", "apps/extension", "apps/macos", "apps/ui"];
// A workspace's entry in bun.lock: its key, then its name, then the version line this matches.
const lockVersion = (workspace: string) =>
  new RegExp(`^( {4}"${workspace}": \\{\\n {6}"name": "[^"]+",\\n {6}"version": ")([^"]*)(")`, "m");

function current(): string {
  return JSON.parse(read("package.json")).version;
}

function found(): Array<[string, string | undefined]> {
  const out: Array<[string, string | undefined]> = FILES.map((f) => [f, JSON.parse(read(f)).version]);
  const lock = read("bun.lock");
  for (const w of WORKSPACES) out.push([`bun.lock workspaces["${w}"]`, lock.match(lockVersion(w))?.[2]]);
  return out;
}

function set(version: string): void {
  if (!valid(version)) fail(`not a version (x.y.z, each 0-65535, not 0.0.0): ${version}`);
  // Everything is checked before the first write, so a failure changes no file.
  const writes = FILES.map((f): [string, string] => {
    const text = read(f);
    if (!TOP_LEVEL.test(text)) fail(`${f} has no top-level "version"`);
    const next = text.replace(TOP_LEVEL, `  "version": "${version}"`);
    if (JSON.parse(next).version !== version) fail(`${f}: the top-level "version" is not the one JSON reads`);
    return [f, next];
  });
  // bun.lock is not JSON (trailing commas): replace the version lines in place, as bun writes them.
  let lock = read("bun.lock");
  for (const w of WORKSPACES) {
    if (!lockVersion(w).test(lock)) fail(`bun.lock has no "version" for workspace ${w}`);
    lock = lock.replace(lockVersion(w), `$1${version}$3`);
  }
  writes.push(["bun.lock", lock]);
  for (const [f, text] of writes) writeFileSync(join(root, f), text);
  console.log(`version ${version}: ${FILES.length} files and bun.lock`);
}

function notes(label: string): string {
  const lines = read("CHANGELOG.md").split("\n");
  const heading = new RegExp(`^## \\[${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`);
  const start = lines.findIndex((l) => heading.test(l));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  // The section ends at the next version heading or at the link definitions closing the file.
  const end = rest.findIndex((l) => l.startsWith("## ") || /^\[[^\]]+\]: /.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
}

function check(tag: string | undefined): void {
  const version = current();
  const problems: string[] = [];
  if (!valid(version)) problems.push(`package.json has "${version}", not x.y.z (each 0-65535, not 0.0.0)`);
  for (const [where, v] of found()) if (v !== version) problems.push(`${where} has ${v ?? "no version"}, expected ${version}`);
  if (problems.length) problems.push("Run `bun run version:set <x.y.z>` to write one version everywhere.");
  if (tag !== undefined) {
    if (tag !== `v${version}`) problems.push(`tag ${tag} does not match version ${version} (expected v${version})`);
    if (!notes(version)) problems.push(`CHANGELOG.md has no "## [${version}]" section with notes`);
  }
  if (problems.length) fail(problems.join("\n"));
  console.log(`version ${version}: all files agree${tag ? `, tag ${tag} matches` : ""}`);
}

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

const [command, arg] = process.argv.slice(2);
if (command === undefined) console.log(current());
else if (command === "set" && arg) set(arg);
else if (command === "check") check(arg);
else if (command === "notes") {
  const text = notes(arg ?? current());
  if (!text) fail(`CHANGELOG.md has no "## [${arg ?? current()}]" section with notes`);
  console.log(text);
} else fail("usage: version.mts [set <x.y.z> | check [v<tag>] | notes [label]]");
