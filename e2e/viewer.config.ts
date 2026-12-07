// The viewer on the Vite dev server with fixture data (`?data=demo`, `worst`, `empty`, `one`, `huge`; apps/ui/src/dev).
// No daemon, no ffmpeg, no macOS: the fastest check of every screen, in Chromium and in WebKit (the engine of the
// Tape window's WKWebView).
import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";
import { NO_DAEMON, node, vite } from "./apps.ts";

const app = {
  url: "http://127.0.0.1:0",
  command: {
    executable: node,
    args: [vite, "--host", "127.0.0.1", "--port", "{port}", "--strictPort", "--bypass-lock"],
    cwd: "../apps/ui",
    // --bypass-lock: each target starts its own server, and a developer's `npm run dev` may run beside them.
    // vite.config.ts proxies /api to TAPE_PORT; fixtures answer the rest, so this must never be the user's :47823.
    env: { TAPE_PORT: NO_DAEMON },
    log: ".e2e/logs/viewer-vite.log",
  },
};

// Dates render the same on every machine and in CI: the screenshots compare them.
const engine = { viewport: { width: 1280, height: 800 }, locale: "en-US", timezoneId: "UTC" } as const;

export default {
  tests: "viewer/**/*.e2e.ts",
  output: ".e2e/viewer",
  targets: [
    { name: "chromium", engine: web(engine), app },
    { name: "webkit", engine: web({ ...engine, browser: "webkit" }), app },
  ],
} satisfies E2EConfig;
