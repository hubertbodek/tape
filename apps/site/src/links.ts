import { RELEASE } from "./release";

export const GITHUB = "https://github.com/hubertbodek/tape";

// The README's install steps: the DMG, building from source and connecting an agent.
export const INSTALL = `${GITHUB}#install`;

// With a published release the button downloads its DMG straight away; before the first one it sends people
// to the install steps.
export const GET_TAPE = {
  label: "Get Tape for Mac",
  href: RELEASE ? RELEASE.dmg : INSTALL,
  // Shown as the button's tooltip, so people see what the click downloads.
  meta: RELEASE
    ? `Tape ${RELEASE.version} · ${Math.round(RELEASE.size / 1e6)} MB · macOS 15+ on Apple silicon`
    : "macOS 15+ on Apple silicon",
};

// Umami Cloud counts page views and clicks on the links below, without cookies (PRIVACY.md → The Tape website).
// It reports only from this host, so `astro dev`, `astro preview` and pull request builds send nothing.
export const UMAMI = {
  src: "https://cloud.umami.is/script.js",
  websiteId: "84990770-08ba-4eac-860a-c44da0590c43",
  domains: "hubertbodek.github.io",
};
