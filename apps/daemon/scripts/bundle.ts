#!/usr/bin/env node
// Bundles the daemon and the MCP server into one ESM file each, dependencies included, for the
// release Tape.app (apps/macos/RELEASE.md): <outdir>/main.mjs and <outdir>/mcp.mjs.
// Usage: node apps/daemon/scripts/bundle.ts <outdir>
import { build } from "esbuild";
import { join } from "node:path";

const outdir = process.argv[2];
if (!outdir) {
  console.error("usage: bundle.ts <outdir>");
  process.exit(2);
}
const src = join(import.meta.dirname, "..", "src");

await build({
  entryPoints: { main: join(src, "daemon", "main.ts"), mcp: join(src, "mcp", "main.ts") },
  outdir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.18",
  // src/core/layout.ts: resolve the UI, extension and MCP server inside Contents/Resources.
  define: { TAPE_RELEASE: "true" },
  // CommonJS dependencies (ws) call require() for Node built-ins, which ESM output lacks.
  banner: { js: 'import { createRequire as __tapeRequire } from "node:module"; const require = __tapeRequire(import.meta.url);' },
  // ws loads these optional native speedups inside try/catch and works without them.
  external: ["bufferutil", "utf-8-validate"],
  legalComments: "eof",
  logLevel: "warning",
});
