// The viewer for an agent to walk: one isolated daemon (Chromium) with a library of a few recordings, as a person
// who has used Tape a while sees it. `e2e mcp` (.mcp.json) and `e2e explore` (explore.config.ts) start from it.
import { defineConfig } from "e2e";
import { target } from "./daemon.config.ts";
import { libraryWith } from "./library.ts";

const library = libraryWith(["Checkout returns 500 on save", "Login redirect loop", undefined]);

export default defineConfig({
  tests: "daemon/**/*.e2e.ts",
  output: ".e2e/agent",
  services: { chromium: library, webkit: library },
  targets: [target("chromium")],
});
