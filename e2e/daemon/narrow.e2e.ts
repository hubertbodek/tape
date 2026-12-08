// The narrowest phone width, 320px: nothing may push the page sideways or clip a card.
import { expect } from "e2e";
import { describe, test } from "./test.ts";

describe("at 320px", () => {
  test.beforeEach(async ({ browser }) => {
    await browser.setViewport({ width: 320, height: 700 });
  });

  test("a library card fits inside main's padding", async ({ app, browser, recording }) => {
    const link = `a[href="/r/${recording}"]`;
    await app.open("/");
    await browser.locator(link).waitFor();

    // Inside main's padding, not just the viewport: a 300px card in a 280px column clips its border.
    const fit = await browser.evaluate((sel) => {
      const main = document.querySelector("main")!;
      return {
        cardRight: document.querySelector(sel)!.closest("[data-slot=card]")!.getBoundingClientRect().right,
        column: main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight),
      };
    }, link);

    expect(fit.cardRight).toBeLessThanOrEqual(fit.column);
  });

  test("the viewer has no horizontal overflow", async ({ app, browser, recording }) => {
    await app.open(`/r/${recording}`);
    await browser.locator("[data-event]").first().waitFor();

    const sideways = await browser.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

    expect(sideways).toBeLessThanOrEqual(0);
  });

  test("the side panel's tabs fade at the edge when they scroll", async ({ app, browser, recording }) => {
    await app.open(`/r/${recording}`);
    await browser.locator("[data-event]").first().waitFor();

    const tabs = () =>
      browser.evaluate(() => {
        const t = document.querySelector("[data-slot=tabs-list]")!;
        return {
          overflows: t.scrollWidth > t.clientWidth,
          faded: t.hasAttribute("data-more-end") && getComputedStyle(t).maskImage !== "none",
        };
      });

    // The fade follows the tabs' size a moment after they lay out (an observer sets data-more-end), so it is waited for.
    await expect
      .poll(async () => {
        const t = await tabs();
        return !t.overflows || t.faded;
      })
      .toBe(true);
  });

  test("a browser tab's header has no Back or Forward (the browser has its own)", async ({ app, browser, screen, recording }) => {
    await app.open(`/r/${recording}`);
    await browser.locator("[data-event]").first().waitFor();

    await expect(screen.getByRole("button", /^(Back|Forward)$/)).toHaveCount(0);
  });
});
