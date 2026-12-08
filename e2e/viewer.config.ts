// The viewer built with its fixture data (`?data=demo`, `worst`, `empty`, `one`, `huge`; apps/ui/src/dev) and served
// by viewer.serve.ts. No daemon, no ffmpeg, no macOS: the fastest check of every screen, in Chromium and in WebKit (the
// engine of the Tape window's WKWebView).
import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";
import { join } from "node:path";
import { node } from "./apps.ts";

/** One server for both targets: the runner starts a command the targets share once. */
const app = {
  url: "http://127.0.0.1:0",
  command: {
    executable: node,
    args: [join(import.meta.dirname, "viewer.serve.ts"), "{port}"],
    // It builds the UI first, which takes longer on a loaded machine.
    startupTimeout: 120_000,
    log: ".e2e/logs/viewer-serve.log",
  },
};

// Dates render the same on every machine and in CI: the screenshots compare them.
const engine = { viewport: { width: 1280, height: 800 }, locale: "en-US", timezoneId: "UTC" } as const;

export default {
  tests: "viewer/**/*.e2e.ts",
  output: ".e2e/viewer",
  // Every test opens its own page on fixture data, so any test runs beside any other. CI sets no worker count of its
  // own: the runner would use one there.
  fullyParallel: true,
  workers: 4,
  // No retries, in CI either (where the runner would default to one): a test that passes only on a second try is a
  // flaky test, and a retry would hide it.
  retries: 0,
  // A failed test keeps its trace (e2e's default, spelled out): with no retries, a flake seen only in CI must leave
  // something to debug.
  trace: "retain-on-failure",
  targets: [
    { name: "chromium", engine: web(engine), app },
    { name: "webkit", engine: web({ ...engine, browser: "webkit" }), app },
  ],
} satisfies E2EConfig;
