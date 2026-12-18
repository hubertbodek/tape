import { defineConfig, fontProviders } from "astro/config";
import sitemap from "@astrojs/sitemap";

// Keep the design review and its artwork out of the public Pages build.
const review = {
  name: "tape-designs",
  hooks: {
    "astro:config:setup"({ command, injectRoute }) {
      if (command !== "dev" && process.env.TAPE_VARIANTS !== "1") return;
      for (const [path, page] of Object.entries({
        "": "Compare",
        "/type": "type/Page",
        "/a": "cassette/Page",
        "/b": "signal/Signal",
        "/c": "bug/Bug",
        "/d": "desktop/Desktop",
      })) {
        injectRoute({ pattern: `/compare${path}`, entrypoint: new URL(`./src/variants/${page}.astro`, import.meta.url) });
      }
    },
  },
};

// The Pages workflow sets SITE_URL and BASE_PATH from actions/configure-pages; locally the page is served from /.
export default defineConfig({
  site: process.env.SITE_URL || "https://hubertbodek.github.io",
  // configure-pages gives "/tape" without the trailing slash, which would list the page twice in the sitemap.
  base: `${(process.env.BASE_PATH || "").replace(/\/$/, "")}/`,
  integrations: [review, sitemap({ filter: (url) => !new URL(url).pathname.split("/").includes("compare") })],
  // The daemon's express hoists cookie@0.7 to the root node_modules, where Astro's prerender bundle would find it
  // instead of its own cookie@2. Bundling the package resolves it from Astro's side.
  vite: { environments: { prerender: { resolve: { noExternal: ["cookie"] } } } },
  fonts: [
    {
      provider: fontProviders.fontsource(),
      name: "Geist",
      cssVariable: "--font-geist",
      weights: ["100 900"],
      styles: ["normal"],
      fallbacks: ["sans-serif"],
    },
    {
      provider: fontProviders.fontsource(),
      name: "Geist Mono",
      cssVariable: "--font-geist-mono",
      weights: [400],
      styles: ["normal"],
      fallbacks: ["monospace"],
    },
  ],
});
