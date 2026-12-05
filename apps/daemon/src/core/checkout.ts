// Which checkout a daemon runs from, and a fingerprint of its browser extension.
// With several git worktrees, `npm run tape:use` points the installed Tape at one of them: it copies
// that checkout's extension to one stable folder (loaded unpacked once) and stamps the copy with
// `version.json`. The daemon sends its own fingerprint to the extension, which reloads itself when
// the two differ, so switching worktrees never needs a trip to chrome://extensions.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** The repo root this code was loaded from (apps/daemon/src/core → four levels up). */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const EXTENSION_DIR = join(REPO_ROOT, "apps", "extension");
/** Written into the synced copy; never part of the fingerprint. */
export const EXTENSION_STAMP = "version.json";

export interface CheckoutInfo {
  path: string;
  branch?: string;
  commit?: string;
}

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && !(d === dir && e.name === EXTENSION_STAMP)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** Short sha256 over every file's relative path and bytes. Same files → same hash, on any checkout. */
export function extensionHash(dir: string = EXTENSION_DIR): string {
  const h = createHash("sha256");
  for (const f of files(dir)) {
    h.update(relative(dir, f));
    h.update("\0");
    h.update(readFileSync(f));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

/** Replaces `dest` with a copy of `src` plus `version.json` holding the hash. Returns the hash. */
export async function syncExtension(src: string, dest: string): Promise<string> {
  const hash = extensionHash(src);
  await mkdir(dest, { recursive: true });
  // Clear the contents, not the folder: Chrome keeps the loaded extension's path.
  for (const name of await readdir(dest)) await rm(join(dest, name), { recursive: true, force: true });
  for (const f of files(src)) {
    const to = join(dest, relative(src, f));
    await mkdir(dirname(to), { recursive: true });
    await cp(f, to);
  }
  await writeFile(join(dest, EXTENSION_STAMP), JSON.stringify({ hash, source: src }, null, 2) + "\n");
  return hash;
}

/** Branch and commit of `root`; fields stay empty outside git. */
export function checkoutInfo(root: string = REPO_ROOT): CheckoutInfo {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
    } catch {
      return undefined;
    }
  };
  const path = git("rev-parse", "--show-toplevel") ?? root;
  return { path, branch: git("rev-parse", "--abbrev-ref", "HEAD"), commit: git("rev-parse", "--short", "HEAD") };
}
