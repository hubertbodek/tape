// Selecting a time range on the demo recording and copying its ref. The demo's failure fits in one second: the click
// on Save at 9.8 s, the 500 from /api/save at 10.1 s and the console error at 10.4 s, so the range keeps milliseconds.
import { describe, test, type Browser } from "@e2e-dev/web";
import type { Screen } from "e2e";
import { expect } from "e2e";

const RECORDING = "/r/k3x9demo?data=demo";
/** The ref the demo's "500 → console error" range copies as, and the viewer link it opens as. */
const RANGE_REF = "tape://1/@0:10.100-0:10.400";
const RANGE_LINK = `${RECORDING}&at=10100&to=10400`;

/**
 * Runs before the page's scripts: keeps what the page writes to the clipboard in `window.__copied`. This suite has no
 * clipboard permission to read it back (the daemon suite reads the real one).
 */
function keepCopies() {
  const w = window as unknown as { __copied: string | null };
  w.__copied = null;
  const clipboard = {
    writeText: async (text: string) => {
      w.__copied = text;
    },
  };
  Object.defineProperty(Navigator.prototype, "clipboard", { get: () => clipboard, configurable: true });
}
/** The shortcuts and the controls wake once the recording's meta has loaded; its Copy moment button shows it has. */
const ready = (screen: Screen) => screen.getByRole("button", "Copy moment ref").waitFor();
const copied = (browser: Browser) => browser.evaluate(() => (window as unknown as { __copied: string | null }).__copied);

describe("time range", () => {
  test.beforeEach(async ({ browser }) => {
    await browser.addInitScript(keepCopies);
  });

  test("picking a start and an end from the events copies the range to the millisecond", async ({ app, browser, screen }) => {
    await app.open(RECORDING);
    await ready(screen);

    await screen.getByRole("button", "Select a range").tap();
    await screen.getByRole("combobox", "Start").tap();
    await screen.getByRole("option", /^0:10\.100 network/).tap();
    await screen.getByRole("combobox", "End").tap();
    await screen.getByRole("option", /^0:10\.400 error/).tap();
    await screen.getByRole("button", "Copy range").tap();

    await expect.poll(() => copied(browser)).toBe(RANGE_REF);
    await expect(browser.locator("[data-slot=range-length]")).toHaveText("300 ms");
    await expect(browser.locator("[data-event][data-in-range]")).toHaveCount(3); // the 500, the error, the voice line over both
  });

  test("with only a start picked, R and the copy button copy one moment", async ({ app, browser, screen }) => {
    await app.open(RECORDING);
    await ready(screen);

    // From the start of the recording, R starts the range at the nearest point: the first voice line, at 0.5 s.
    await browser.keyboard.press("r");
    await screen.getByRole("button", "Copy moment").tap();

    await expect.poll(() => copied(browser)).toBe("tape://1/@0:00.500");
  });

  test("a range link opens with its range selected on the tape and in the list", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);

    await expect(screen.getByRole("combobox", "Start")).toContainText("0:10.100");
    await expect(screen.getByRole("combobox", "End")).toContainText("0:10.400");
    await expect(browser.locator("[data-slot=range-ref]")).toHaveText(RANGE_REF);
    await expect(browser.locator(".v-tape [data-slot=range-band]")).toHaveCount(1);
    await expect(browser.locator("[data-event][data-in-range]")).toHaveCount(3);
  });

  test("a range link deep into a long recording scrolls the list to the range's first row", async ({ app, browser }) => {
    // 35 minutes into a recording with an event every 0.7 s: three thousand rows down.
    await app.open("/r/h0huge?data=huge&at=2100000&to=2102100");

    await expect
      .poll(() =>
        browser.evaluate(() => {
          const box = document.querySelector(".v-panel [role=tabpanel]")?.getBoundingClientRect();
          const row = document.querySelector(".v-panel [data-in-range]")?.getBoundingClientRect();
          return !!box && !!row && row.top >= box.top && row.bottom <= box.bottom;
        }),
      )
      .toBe(true);
  });

  test("Esc clears the range", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);

    await browser.keyboard.press("Escape");

    await expect(screen.getByRole("group", "Time range")).toHaveCount(0);
    await expect(browser.locator("[data-event][data-in-range]")).toHaveCount(0);
  });

  test("dragging on the tape still scrubs, and leaves the range as it was", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);
    const strip = screen.getByRole("slider", "Tape position");
    const box = await browser.evaluate(() => {
      const r = document.querySelector(".v-tape [role=slider]")!.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });

    await browser.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
    await browser.mouse.down();
    for (let i = 1; i <= 5; i++) await browser.mouse.move(box.x + box.width * (0.5 + i * 0.05), box.y + box.height / 2);
    await browser.mouse.up();

    // 75% of the demo's 42 s.
    await expect.poll(async () => Number(await strip.getAttribute("aria-valuenow"))).toBeGreaterThan(30_000);
    await expect(browser.locator("[data-slot=range-ref]")).toHaveText(RANGE_REF);
  });
});
