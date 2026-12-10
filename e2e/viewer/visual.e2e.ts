// Screenshots of the main screens on demo data, light and dark, compared with the committed ones in
// visual.e2e.ts-snapshots/ (one per screen, browser and OS). After a change on purpose: `npm run viewer -w @tape/e2e --
// --update-snapshots` on macOS, and the Screenshots workflow for Linux (CI compares those).
import { describe, test, type Browser } from "@e2e-dev/web";
import { expect } from "e2e";

// fixtures.ts dates every recording relative to this moment ("25 minutes ago").
const FIXTURE_NOW = "2026-12-05T14:20:00Z";

/**
 * Waits for every image, the fonts and two painted frames: the cards' posters load lazily, and the timeline rows use
 * content-visibility, which WebKit once left unpainted (borders without text) in a screenshot taken at once.
 */
const loaded = (browser: Browser) =>
  browser.evaluate(async () => {
    await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    return null;
  });

describe("screenshots", () => {
  test.beforeEach(async ({ browser }) => {
    await browser.clock.setFixedTime(FIXTURE_NOW);
  });

  for (const scheme of ["light", "dark"] as const) {
    test(`library, ${scheme}`, async ({ app, browser, screen }) => {
      await browser.emulateMedia({ colorScheme: scheme });
      await app.open("/?data=demo");
      await screen.getByRole("link", "Search results flicker").waitFor();
      await loaded(browser);

      await expect(screen).toHaveScreenshot(`library-${scheme}.png`);
    });

    test(`recording, ${scheme}`, async ({ app, browser, screen }) => {
      await browser.emulateMedia({ colorScheme: scheme });
      await app.open("/r/k3x9demo?data=demo");
      await browser.locator("[data-event]").first().waitFor();
      await loaded(browser);

      await expect(screen).toHaveScreenshot(`recording-${scheme}.png`);
    });
  }
});
