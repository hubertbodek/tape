export const GITHUB = "https://github.com/hubertbodek/tape";

// Until the release workflow (#19) publishes a DMG, the button sends people to the README's install steps.
// Once it does: { label: "Download for macOS", href: `${GITHUB}/releases/latest`, icon: "M12 4v12M6 11l6 6 6-6M5 20h14" }.
export const GET_TAPE = {
  label: "Get Tape on GitHub",
  href: `${GITHUB}#install`,
  icon: "M5 12h14M13 6l6 6-6 6",
};
