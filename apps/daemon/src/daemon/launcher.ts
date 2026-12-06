// The stable command agents register: <TAPE_HOME>/bin/tape-mcp, a shell script that execs the MCP
// server of the Tape that last started. Agents keep one path while Tape.app moves or updates; the
// daemon rewrites the script on every start (and before Connect Agent… registers it).
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MCP_ENTRY, RELEASE } from "../core/layout.ts";
import { tapeHome } from "../core/store.ts";

export interface LauncherTarget {
  /** Absolute path of the launcher script. */
  path: string;
  /** Absolute path of the Node binary it runs. */
  node: string;
  /** Absolute path of the MCP server entry it runs. */
  entry: string;
}

export const launcherPath = (home = tapeHome()) => join(home, "bin", "tape-mcp");

/**
 * What this daemon's launcher runs: in the release app its bundled Node and daemon/mcp.mjs; from a
 * checkout this Node and apps/daemon/src/mcp/main.ts, under TAPE_ROOT when Tape.app passes it (the
 * stable link `npm run tape:use` points at the live checkout).
 */
export function defaultLauncher(): LauncherTarget {
  const root = process.env.TAPE_ROOT;
  return {
    path: launcherPath(),
    node: process.execPath,
    entry: root && !RELEASE ? join(root, "apps", "daemon", "src", "mcp", "main.ts") : MCP_ENTRY,
  };
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function launcherScript({ node, entry }: Pick<LauncherTarget, "node" | "entry">): string {
  return `#!/bin/sh
# Tape's MCP server. Tape rewrites this file every time it starts; register this path with agents.
if [ ! -x ${sh(node)} ] || [ ! -f ${sh(entry)} ]; then
  echo "tape-mcp: Tape moved or was removed. Open Tape.app once to repair this launcher." >&2
  exit 1
fi
exec ${sh(node)} ${sh(entry)} "$@"
`;
}

/** Writes the launcher when its content differs, through a temp file so agents never run half a script. */
export async function writeLauncher(target: LauncherTarget): Promise<boolean> {
  const text = launcherScript(target);
  if ((await readFile(target.path, "utf8").catch(() => null)) === text) return false;
  await mkdir(dirname(target.path), { recursive: true });
  const tmp = `${target.path}.${process.pid}.tmp`;
  await writeFile(tmp, text, { mode: 0o755 });
  await chmod(tmp, 0o755);
  await rename(tmp, target.path);
  return true;
}
