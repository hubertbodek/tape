import { RELEASE } from "./release";

export const GITHUB = "https://github.com/hubertbodek/tape";

// With a published release the button downloads its DMG straight away; before the first one it sends people
// to the README's install steps.
export const GET_TAPE = RELEASE
  ? {
      label: "Download for macOS",
      href: RELEASE.dmg,
      icon: "M12 4v12M6 11l6 6 6-6M5 20h14",
      meta: `Tape ${RELEASE.version} · ${Math.round(RELEASE.size / 1e6)} MB · macOS 15+ on Apple silicon`,
    }
  : {
      label: "Get Tape on GitHub",
      href: `${GITHUB}#install`,
      icon: "M5 12h14M13 6l6 6-6 6",
      meta: "macOS 15+ on Apple silicon",
    };

// Umami Cloud counts page views and clicks on the links below, without cookies (PRIVACY.md → The Tape website).
// It reports only from this host, so `astro dev`, `astro preview` and pull request builds send nothing.
export const UMAMI = {
  src: "https://cloud.umami.is/script.js",
  websiteId: "84990770-08ba-4eac-860a-c44da0590c43",
  domains: "hubertbodek.github.io",
};
