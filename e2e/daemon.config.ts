// The viewer as a person opens it: the built UI (apps/ui/dist) served by an isolated daemon from this checkout, on a
// free port, with a library of its own (library.ts). The user's Tape on :47823 and its library are never touched.
// Build the UI first: `bun run --cwd apps/ui build` (turbo does it for `bun run test:e2e`).
import { defineConfig } from "e2e";
import { web } from "@e2e-dev/web";
import { daemonMain, node } from "./apps.ts";
import { library, type Library } from "./library.ts";

// Copy ref and Copy prompt are read back from the clipboard. WebKit grants writes without asking.
const CLIPBOARD = {
  chromium: { "clipboard-read": "grant", "clipboard-write": "grant" },
  webkit: { "clipboard-read": "grant" },
} as const;

/** One daemon per browser, each with a library of its own: the two never see each other's renames. */
export function target(browser: "chromium" | "webkit") {
  return {
    name: browser,
    engine: web({ browser, viewport: { width: 1440, height: 900 } }),
    app: {
      url: "http://127.0.0.1:0",
      // The daemon serves only requests addressed to it by 127.0.0.1:<port> or localhost:<port>.
      readyUrl: "http://127.0.0.1:{port}/api/health",
      permissions: CLIPBOARD[browser],
      command: {
        executable: node,
        args: [daemonMain],
        cwd: "..",
        env: ({ services }: { services: { chromium: Library; webkit: Library } }) => ({
          ...services[browser].env,
          TAPE_PORT: "{port}",
          TAPE_URL: "http://127.0.0.1:{port}",
        }),
        // bugbash.ts gives each charter its own, since its four daemons run at once.
        log: process.env.E2E_DAEMON_LOG ?? `.e2e/logs/daemon-${browser}.log`,
      },
    },
  } as const;
}

export default defineConfig({
  tests: "daemon/**/*.e2e.ts",
  output: ".e2e/daemon",
  // Every test adds a recording of its own (daemon/test.ts), so any test runs beside any other. CI sets no worker
  // count of its own: the runner would use one there.
  fullyParallel: true,
  workers: 4,
  // No retries, in CI either (where the runner would default to one): a test that passes only on a second try is a
  // flaky test, and a retry would hide it.
  retries: 0,
  // A failed test keeps its trace (e2e's default, spelled out): with no retries, a flake seen only in CI must leave
  // something to debug.
  trace: "retain-on-failure",
  services: { chromium: library, webkit: library },
  targets: [target("chromium"), target("webkit")],
});
