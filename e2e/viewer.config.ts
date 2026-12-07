// The viewer on the Vite dev server with fixture data (`?data=demo`, `worst`, `empty`, `one`, `huge`; apps/ui/src/dev).
// No daemon, no ffmpeg, no macOS: the fastest check of every screen, in Chromium and in WebKit (the engine of the
// Tape window's WKWebView).
import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";
import { join } from "node:path";
import { NO_DAEMON, node, vite } from "./apps.ts";

/** One dev server per target, each pre-bundling into its own cache (viewer.vite.config.ts), never apps/ui's. */
const app = (browser: string) => ({
  url: "http://127.0.0.1:0",
  command: {
    executable: node,
    args: [
      vite,
      "--config",
      join(import.meta.dirname, "viewer.vite.config.ts"),
      "--host",
      "127.0.0.1",
      "--port",
      "{port}",
      "--strictPort",
      "--bypass-lock",
    ],
    cwd: "../apps/ui",
    // --bypass-lock: a developer's `npm run dev` may run beside these servers.
    // vite.config.ts proxies /api to TAPE_PORT; fixtures answer the rest, so this must never be the user's :47823.
    env: { TAPE_PORT: NO_DAEMON, E2E_VITE_CACHE: join(import.meta.dirname, ".e2e/vite", browser) },
    log: `.e2e/logs/viewer-vite-${browser}.log`,
  },
});

// Dates render the same on every machine and in CI: the screenshots compare them.
const engine = { viewport: { width: 1280, height: 800 }, locale: "en-US", timezoneId: "UTC" } as const;

export default {
  tests: "viewer/**/*.e2e.ts",
  output: ".e2e/viewer",
  targets: [
    { name: "chromium", engine: web(engine), app: app("chromium") },
    { name: "webkit", engine: web({ ...engine, browser: "webkit" }), app: app("webkit") },
  ],
} satisfies E2EConfig;
