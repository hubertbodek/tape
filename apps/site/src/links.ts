export const GITHUB = "https://github.com/hubertbodek/tape";

// The install section covers both the DMG and building from source.
export const GET_TAPE = {
  label: "Get Tape for Mac",
  href: `${GITHUB}#install`,
};

// Umami Cloud counts page views and clicks on the links below, without cookies (PRIVACY.md → The Tape website).
// It reports only from this host, so `astro dev`, `astro preview` and pull request builds send nothing.
export const UMAMI = {
  src: "https://cloud.umami.is/script.js",
  websiteId: "84990770-08ba-4eac-860a-c44da0590c43",
  domains: "hubertbodek.github.io",
};
