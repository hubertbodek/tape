export const GITHUB = "https://github.com/hubertbodek/tape";

// Until the release workflow (#19) publishes a DMG, the button sends people to the README's install steps.
// Once it does: { label: "Download for macOS", href: `${GITHUB}/releases/latest`, icon: "M12 4v12M6 11l6 6 6-6M5 20h14" }.
export const GET_TAPE = {
  label: "Get Tape on GitHub",
  href: `${GITHUB}#install`,
  icon: "M5 12h14M13 6l6 6-6 6",
};

// Umami Cloud counts page views and clicks on the links below, without cookies (PRIVACY.md → The Tape website).
// It reports only from this host, so `astro dev`, `astro preview` and pull request builds send nothing.
export const UMAMI = {
  src: "https://cloud.umami.is/script.js",
  websiteId: "84990770-08ba-4eac-860a-c44da0590c43",
  domains: "hubertbodek.github.io",
};
