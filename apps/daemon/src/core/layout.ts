// Where the daemon finds the viewer UI, the browser extension and the MCP server. Two layouts:
// - checkout: the .ts sources run from a git checkout (`bun run tape:use`, tests, verify-tape);
// - release: the esbuild bundles inside Tape.app's Contents/Resources (apps/macos/RELEASE.md).
// scripts/bundle.ts defines TAPE_RELEASE for the release bundles; the sources never set it.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

declare const TAPE_RELEASE: boolean | undefined;

/** True inside the release bundles (Contents/Resources/daemon/*.mjs). */
export const RELEASE: boolean = typeof TAPE_RELEASE !== "undefined" && TAPE_RELEASE;

const here = dirname(fileURLToPath(import.meta.url));
/** The repo root (apps/daemon/src/core → four levels up) or Contents/Resources (daemon/main.mjs → one up). */
export const ROOT = RELEASE ? join(here, "..") : join(here, "..", "..", "..", "..");
/** The built React UI. */
export const UI_DIR = RELEASE ? join(ROOT, "ui") : join(ROOT, "apps", "ui", "dist");
/** The unpacked browser extension this daemon ships. */
export const EXTENSION_DIR = RELEASE ? join(ROOT, "extension") : join(ROOT, "apps", "extension");
/** The stdio MCP server agents run. */
export const MCP_ENTRY = RELEASE ? join(ROOT, "daemon", "mcp.mjs") : join(ROOT, "apps", "daemon", "src", "mcp", "main.ts");
/** ffmpeg, ffprobe and whisper-cli shipped next to the bundled Node; none in a checkout (they come from PATH). */
export const BIN_DIR: string | undefined = RELEASE ? join(ROOT, "..", "Helpers") : undefined;
