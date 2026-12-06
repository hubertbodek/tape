import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const DAEMON = `http://127.0.0.1:${process.env.TAPE_PORT ?? 47823}`;
const DEV_PORT = 5173;

/**
 * Preloads the two Latin Geist files. Without it the browser finds them only after the 500 KB bundle has run and
 * rendered text, so on a slow connection the first paint uses the fallback font and every line shifts when Geist swaps in.
 */
function preloadFonts(): Plugin {
  return {
    name: "tape:preload-fonts",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        return Object.keys(ctx.bundle ?? {})
          .filter((file) => /\/geist(-mono)?-latin-wght-normal-[\w-]+\.woff2$/.test(file))
          .map((file) => ({
            tag: "link",
            attrs: { rel: "preload", href: `/${file}`, as: "font", type: "font/woff2", crossorigin: "" },
            injectTo: "head" as const,
          }));
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), preloadFonts()],
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "./src") },
  },
  server: {
    port: DEV_PORT,
    strictPort: true,
    proxy: {
      "/api": {
        target: DAEMON,
        // The daemon serves only requests addressed to it (Host: 127.0.0.1:<port>), not to this dev server.
        changeOrigin: true,
        configure(proxy) {
          // The daemon only accepts writes from its own origin. Vouch for this dev server, not for any page that calls it.
          proxy.on("proxyReq", (req) => {
            const origin = req.getHeader("origin");
            if (origin === `http://localhost:${DEV_PORT}` || origin === `http://127.0.0.1:${DEV_PORT}`) req.setHeader("origin", DAEMON);
          });
        },
      },
    },
  },
});
