// The viewer suite's app: builds apps/ui with its fixtures (viewer.vite.config.ts) and serves the build with
// `vite preview` on the port given. A build, not the dev server: the dev server transforms hundreds of modules on
// every page load and renders with development React, so the 1,000-recording fixture took seconds per check.
// Usage: node viewer.serve.ts <port>
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, preview } from "vite";
import { NO_DAEMON, ui } from "./apps.ts";

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) throw new Error(`usage: node viewer.serve.ts <port>, got ${process.argv[2]}`);

// vite.config.ts proxies /api to TAPE_PORT: requests the fixtures do not cover fail at once, never reach the user's Tape.
process.env.TAPE_PORT = NO_DAEMON;
const configFile = join(import.meta.dirname, "viewer.vite.config.ts");
// A folder of this process's own: runs side by side (shards, bug bash charters) never share a build.
const outDir = await mkdtemp(join(tmpdir(), "tape-viewer-"));

await build({ configFile, root: ui, build: { outDir, emptyOutDir: true, reportCompressedSize: false } });
const server = await preview({ configFile, root: ui, build: { outDir }, preview: { host: "127.0.0.1", port, strictPort: true } });
console.log(`viewer build served at http://127.0.0.1:${port}/`);

// The runner stops the command with SIGTERM. The build goes with it; the server closes with the process.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    rmSync(outDir, { recursive: true, force: true });
    void server.close();
    process.exit(0);
  });
}
