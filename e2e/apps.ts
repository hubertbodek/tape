// How the configs start Tape's apps: each one with this Node, from the checkout, on a free port.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

/** Absolute path of a package's own bin script, so the runner starts it without a shell or npx. */
function bin(pkg: string, name: string, from: string): string {
  const manifest = require.resolve(`${pkg}/package.json`, { paths: [from] });
  const field = (require(manifest) as { bin: string | Record<string, string> }).bin;
  return join(dirname(manifest), typeof field === "string" ? field : field[name]!);
}

export const repo = join(import.meta.dirname, "..");
export const node = process.execPath;
export const ui = join(repo, "apps/ui");
export const site = join(repo, "apps/site");
export const daemonMain = join(repo, "apps/daemon/src/daemon/main.ts");
export const vite = bin("vite", "vite", ui);

/** The port nothing answers on: requests the viewer's fixtures do not cover fail at once, never reach the user's Tape. */
export const NO_DAEMON = "1";
