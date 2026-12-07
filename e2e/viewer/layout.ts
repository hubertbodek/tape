import type { Browser } from "@e2e-dev/web";

/** How many pixels the page is wider than the viewport; 0 or less means nothing pushes it sideways. */
export const overflow = (browser: Browser): Promise<number> =>
  browser.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
