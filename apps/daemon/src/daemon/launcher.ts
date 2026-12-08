// The stable command agents register: <TAPE_HOME>/bin/tape-mcp, a shell script that execs the MCP
// server of the Tape that last started. Agents keep one path while Tape.app moves or updates; the
// daemon rewrites the script on every start (and before Connect Agent… registers it).
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { MCP_ENTRY, RELEASE } from "../core/layout.ts";
import { tapeHome } from "../core/store.ts";

export interface LauncherTarget {
  /** Absolute path of the launcher script. */
  path: string;
  /** Absolute path of the Node binary it runs. */
  node: string;
  /** Absolute path of the MCP server entry it runs. */
  entry: string;
  /** TAPE_* defaults for the MCP server, so it reads this daemon's library; the agent's own values win. */
  env?: Record<string, string>;
}

/**
 * Whether this daemon may repoint the launcher: the release app, a dev build Tape.app started
 * (TAPE_ROOT), or a daemon with a library of its own (TAPE_HOME). A checkout daemon started by hand on
 * the shared library leaves it to the app, so agents never end up on a stray worktree.
 */
export const ownsLauncher = RELEASE || !!process.env.TAPE_ROOT || !!process.env.TAPE_HOME;

/** Absolute, so agents started from any directory find it (TAPE_HOME may be relative). */
export const launcherPath = (home = tapeHome()) => resolve(home, "bin", "tape-mcp");

/**
 * What this daemon's launcher runs: in the release app its bundled Node and daemon/mcp.mjs; from a
 * checkout this Node and apps/daemon/src/mcp/main.ts, under TAPE_ROOT when Tape.app passes it (the
 * stable link `npm run tape:use` points at the live checkout).
 */
export function defaultLauncher(): LauncherTarget {
  const root = process.env.TAPE_ROOT;
  const env: Record<string, string> = {};
  for (const k of ["TAPE_HOME", "TAPE_PORT", "TAPE_URL", "TAPE_APP_BINARY"]) if (process.env[k]) env[k] = process.env[k]!;
  // The OCR settings too, so an agent's get_frames reads frames for secrets the way this daemon would (redact.ts),
  // empty included: TAPE_OCR_HELPER="" turns the helper off over TAPE_APP_BINARY.
  for (const k of ["TAPE_OCR_HELPER", "TAPE_OCR"]) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  if (env.TAPE_HOME) env.TAPE_HOME = resolve(env.TAPE_HOME);
  return {
    path: launcherPath(),
    node: process.execPath,
    entry: root && !RELEASE ? join(root, "apps", "daemon", "src", "mcp", "main.ts") : MCP_ENTRY,
    env,
  };
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function launcherScript({ node, entry, env = {} }: Omit<LauncherTarget, "path">): string {
  const defaults = Object.entries(env).map(([k, v]) => `[ -n "\${${k}+x}" ] || ${k}=${sh(v)}; export ${k}\n`);
  return `#!/bin/sh
# Tape's MCP server. Tape rewrites this file every time it starts; register this path with agents.
if [ ! -x ${sh(node)} ] || [ ! -f ${sh(entry)} ]; then
  echo "tape-mcp: Tape moved or was removed. Open Tape.app once to repair this launcher (quit any Tape still running first)." >&2
  exit 1
fi
${defaults.join("")}exec ${sh(node)} ${sh(entry)} "$@"
`;
}

/** Writes the launcher when its content differs, through a temp file so agents never run half a script. */
export async function writeLauncher(target: LauncherTarget): Promise<boolean> {
  const text = launcherScript(target);
  if ((await readFile(target.path, "utf8").catch(() => null)) === text) return false;
  await mkdir(dirname(target.path), { recursive: true });
  const tmp = `${target.path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text, { mode: 0o755 });
    await chmod(tmp, 0o755);
    await rename(tmp, target.path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return true;
}
