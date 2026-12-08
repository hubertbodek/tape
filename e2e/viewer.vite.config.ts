// apps/ui's Vite config for the viewer suite: a production build that keeps the fixtures (`?data=demo`, `worst`,
// `empty`, `one`, `huge`; apps/ui/src/dev). They sit behind `import.meta.env.DEV`, which only this build sets.
import { mergeConfig } from "vite";
import ui from "../apps/ui/vite.config.ts";

export default mergeConfig(ui, {
  define: { "import.meta.env.DEV": "true" },
  // vite.config.ts proxies /api to TAPE_PORT; viewer.serve.ts sets it to a port nothing answers on.
  logLevel: "warn",
});
