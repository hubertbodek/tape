// The landing page (apps/site) as GitHub Pages serves it: the static build, from a plain file server (static.ts).
// Build it first: `npm run build -w @tape/site` (turbo does it for `npm run test:e2e`).
import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";
import { node, site } from "./apps.ts";

const app = {
  url: "http://127.0.0.1:0",
  command: {
    executable: node,
    args: ["static.ts", `${site}/dist`, "{port}"],
    log: ".e2e/logs/site.log",
  },
};
// The loop on the page plays forever; reduced motion shows its last step, still, as the screenshots need.
const engine = { viewport: { width: 1280, height: 800 }, reducedMotion: "reduce", locale: "en-US" } as const;

export default {
  tests: "site/**/*.e2e.ts",
  output: ".e2e/site",
  targets: [
    { name: "chromium", engine: web(engine), app },
    { name: "webkit", engine: web({ ...engine, browser: "webkit" }), app },
  ],
} satisfies E2EConfig;
