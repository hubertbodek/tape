// apps/ui's Vite config with a cache of the target's own: two dev servers pre-bundling into one folder can collide
// when Vite renames its temp folder into place.
import { mergeConfig } from "vite";
import ui from "../apps/ui/vite.config.ts";

export default mergeConfig(ui, { cacheDir: process.env.E2E_VITE_CACHE });
