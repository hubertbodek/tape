// Selecting a time range on the demo recording and copying its ref. The demo's failure fits in one second: the click
// on Save at 9.8 s, the 500 from /api/save at 10.1 s and the console error at 10.4 s, so the range keeps milliseconds.
import { describe, test, type Browser } from "@e2e-dev/web";
import type { Screen } from "e2e";
import { expect } from "e2e";

const RECORDING = "/r/k3x9demo?data=demo";
/** The ref the demo's "500 → console error" range copies as, and the viewer link it opens as. */
const RANGE_REF = "tape://1/@0:10.100-0:10.400";
const RANGE_LINK = `${RECORDING}&at=10100&to=10400`;
/** The demo recording made by Tape.app: its event times have a fraction (9799.25), and two share a millisecond. */
const APP_RECORDING = "/r/q8r1demo?data=demo";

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
/**
 * The props React last committed to the range bar's root. A new object means the bar rendered again: its parent
 * renders on every playhead tick, and a long recording's bar holds thousands of points.
 */
function rangeBarProps() {
  const bar = document.querySelector("[data-slot=range]") as unknown as Record<string, unknown> | null;
  const key = bar && Object.keys(bar).find((k) => k.startsWith("__reactProps$"));
  return key ? bar[key] : null;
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

  test("an end set to the playhead takes where the tape was scrubbed to", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);
    const box = await browser.evaluate(() => {
      const r = document.querySelector(".v-tape [role=slider]")!.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });
    // 75% of 42 s: 0:31.500. The mouse API has no click, so press and release in place.
    await browser.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2);
    await browser.mouse.down();
    await browser.mouse.up();

    await screen.getByRole("combobox", "End").tap();
    await screen.getByRole("option", "At the playhead").tap();

    await expect(browser.locator("[data-slot=range-ref]")).toHaveText("tape://1/@0:10.100-0:31.500");
  });

  test("the playhead rounds outward to a tenth of a second, so what is under it stays inside", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);
    const playAt = (s: number) =>
      browser.evaluate(`(() => { document.querySelector("section.v-stage video").currentTime = ${s}; return null; })()`);

    await playAt(31.44);
    await screen.getByRole("combobox", "End").tap();
    await screen.getByRole("option", "At the playhead").tap();
    await expect(browser.locator("[data-slot=range-ref]")).toHaveText("tape://1/@0:10.100-0:31.500");

    await playAt(9.96);
    await screen.getByRole("combobox", "Start").tap();
    await screen.getByRole("option", "At the playhead").tap();
    await expect(browser.locator("[data-slot=range-ref]")).toHaveText("tape://1/@0:09.900-0:31.500");
  });

  test("the end can be the recording's own end, with no event there", async ({ app, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);

    await screen.getByRole("combobox", "End").tap();
    await screen.getByRole("option", /^0:42\.000 end/).tap();

    await expect(screen.getByRole("combobox", "End")).toContainText("0:42.000");
  });

  test("letters typed in an open Start list stay with the list", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);
    await screen.getByRole("combobox", "Start").tap();
    await screen.getByRole("listbox").waitFor();

    // R would clear the range and K would play, if the viewer's shortcuts took them.
    await browser.keyboard.press("r");
    await browser.keyboard.press("k");

    await expect(screen.getByRole("group", "Time range")).toHaveCount(1);
    await expect(screen.getByRole("button", "Play")).toHaveCount(1);
  });

  test("Clear from the keyboard hands focus back to the button that selects a range", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);
    await browser.evaluate(() => {
      document.querySelector<HTMLElement>("[aria-label='Clear range']")!.focus();
      return null;
    });

    await browser.keyboard.press("Enter");

    await expect(screen.getByRole("group", "Time range")).toHaveCount(0);
    await expect.poll(() => browser.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? null)).toBe("Select a range");
  });

  test("a voice line's ref keeps the milliseconds it starts at", async ({ app, browser }) => {
    await app.open(RECORDING);

    await expect(browser.locator("[data-event='say']").first()).toHaveAttribute("data-ref", "tape://1/@0:00.500");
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
    // React mounts all four thousand rows in one commit. WebKit takes about 2 s for it, and more when four workers
    // share the machine, which is past expect.poll's 5 s. Wait for the range's row under the action timeout first, so
    // the poll below times only the scroll.
    await browser.locator(".v-panel [data-in-range]").first().waitFor();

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
  test("scrubbing the tape leaves the range bar as it is, after its list has been open", async ({ app, browser, screen }) => {
    await app.open(RANGE_LINK);
    await ready(screen);
    await screen.getByRole("combobox", "Start").tap();
    await screen.getByRole("listbox").waitFor();
    await browser.keyboard.press("Escape");
    await expect(screen.getByRole("listbox")).toHaveCount(0);
    await browser.evaluate(`(() => { window.__rangeBar = (${rangeBarProps.toString()})(); return null; })()`);
    const strip = screen.getByRole("slider", "Tape position");
    const box = await browser.evaluate(() => {
      const r = document.querySelector(".v-tape [role=slider]")!.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });

    // Every step of the drag moves the playhead, and the recording renders again around the bar.
    await browser.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
    await browser.mouse.down();
    for (let i = 1; i <= 8; i++) await browser.mouse.move(box.x + box.width * (0.3 + i * 0.05), box.y + box.height / 2);
    await browser.mouse.up();
    await expect.poll(async () => Number(await strip.getAttribute("aria-valuenow"))).toBeGreaterThan(25_000);

    const same = await browser.evaluate(`(() => window.__rangeBar !== null && window.__rangeBar === (${rangeBarProps.toString()})())()`);
    expect(same).toBe(true);
  });

  test("a long recording's list draws only the options in view, and the keys still reach every one", async ({ app, browser }) => {
    // 35 minutes into a recording with an event every 0.7 s: about 2,400 points before the range's end.
    await app.open("/r/h0huge?data=huge&at=2100000&to=2102100");
    // The side panel's five thousand rows take WebKit seconds to read after every step: filter them down to one first.
    // The lists offer every point whatever the filter shows.
    await browser.locator(".v-panel [data-in-range]").first().waitFor();
    await browser.locator("input[aria-label='Filter events']").fill("api/items/3001");
    await expect.poll(() => browser.evaluate(() => document.querySelectorAll(".v-panel [data-event]").length)).toBe(1);
    const list = () =>
      browser.evaluate(() => {
        const content = document.querySelector("[data-slot=select-content][data-open]");
        if (!content) return null;
        const box = content.getBoundingClientRect();
        const options = [...content.querySelectorAll("[role=option]")];
        const inView = options.filter((o) => {
          const r = o.getBoundingClientRect();
          return r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
        });
        return {
          drawn: options.length,
          setSize: Number(options[0]?.getAttribute("aria-setsize")),
          inView: inView.map((o) => o.textContent ?? ""),
          highlighted: content.querySelector("[role=option][data-highlighted]")?.textContent ?? null,
        };
      });
    const highlightedInView = async () => {
      const l = await list();
      return l?.highlighted && l.inView.includes(l.highlighted) ? l.highlighted : null;
    };
    await browser.locator("[data-slot=range] [role=combobox]").first().tap();

    // It opens on the range's start, drawing a few dozen of its options.
    await expect.poll(async () => (await list())?.inView.some((t) => t.startsWith("35:00.000"))).toBe(true);
    const opened = await list();
    expect(opened!.drawn).toBeLessThan(100);
    expect(opened!.setSize).toBeGreaterThan(2000);

    await browser.keyboard.press("End");
    await expect.poll(highlightedInView).toMatch(/^35:01\.400/);
    await browser.keyboard.press("Home");
    await expect.poll(highlightedInView).toBe("At the playhead");
    await browser.keyboard.press("ArrowDown");
    await browser.keyboard.press("Enter");

    await expect
      .poll(() => browser.evaluate(() => document.querySelector("[data-slot=range] [role=combobox]")?.textContent ?? null))
      .toContain("0:00.000 start");
  });

  test("a range link to an app recording's events, rounded as the ref rounds them, opens on those events", async ({ app, screen }) => {
    // The click at 9799.25 ms and the error at 10149.25 ms copy as 0:09.799-0:10.150.
    await app.open(`${APP_RECORDING}&at=9799&to=10150`);
    await ready(screen);

    await expect(screen.getByRole("combobox", "Start")).toContainText("0:09.799 click");
    await expect(screen.getByRole("combobox", "End")).toContainText("0:10.150 error");
    await screen.getByRole("combobox", "Start").tap();
    await expect(screen.getByRole("option", /^0:09\.799/)).toHaveCount(1);
  });

  test("two events in the same millisecond are two options", async ({ app, screen }) => {
    await app.open(`${APP_RECORDING}&at=1000&to=2000`);
    await ready(screen);
    await screen.getByRole("combobox", "Start").tap();

    await expect(screen.getByRole("option", /^0:01\.708 input/)).toHaveCount(1);
    await screen.getByRole("option", /^0:01\.708 click/).tap();

    await expect(screen.getByRole("combobox", "Start")).toContainText("0:01.708 click");
  });

  test("a range link past the recording's end stops at its last point, and one wholly past it selects nothing", async ({
    app,
    browser,
    screen,
  }) => {
    // The video ends at 1:01; a warning comes at 1:01.799, and the End list offers it.
    await app.open(`${APP_RECORDING}&at=9799&to=999999999999`);
    await ready(screen);
    await expect(browser.locator("[data-slot=range-ref]")).toHaveText("tape://3/@0:09.799-1:01.800");

    await app.open(`${APP_RECORDING}&at=999999999999&to=9999999999999`);
    await ready(screen);
    await expect(screen.getByRole("group", "Time range")).toHaveCount(0);
  });

  test("on a phone the ref shows under the range's controls", async ({ app, browser, screen }) => {
    await browser.setViewport({ width: 390, height: 844 });
    await app.open(RANGE_LINK);
    await ready(screen);

    await expect(browser.locator("[data-slot=range-ref]")).toBeVisible();
    await expect(browser.locator("[data-slot=range-ref]")).toHaveText(RANGE_REF);
  });

  test("beside the side panel the ref keeps its full text, on a line of its own when the controls leave no room", async ({
    app,
    browser,
    screen,
  }) => {
    // From about 1024 px the side panel narrows the player, and the ref used to shrink to "ta…" beside the controls.
    for (const width of [1024, 1100, 1180, 1440]) {
      await browser.setViewport({ width, height: 900 });
      await app.open(RANGE_LINK);
      await ready(screen);

      await expect(browser.locator("[data-slot=range-ref]")).toHaveText(RANGE_REF);
      await expect
        .poll(() =>
          browser.evaluate(() => {
            const ref = document.querySelector<HTMLElement>("[data-slot=range-ref]")!;
            return ref.clientWidth > 0 && ref.scrollWidth <= ref.clientWidth;
          }),
        )
        .toBe(true);
    }
  });

  test("the range button pressed from the keyboard hands focus to Start", async ({ app, browser, screen }) => {
    await app.open(RECORDING);
    await ready(screen);
    await browser.evaluate(() => {
      document.querySelector<HTMLElement>("[data-slot=transport] [aria-label='Select a range']")!.focus();
      return null;
    });

    await browser.keyboard.press("Enter");

    await expect(screen.getByRole("group", "Time range")).toHaveCount(1);
    await expect
      .poll(() =>
        browser.evaluate(() => {
          const focused = document.activeElement;
          return focused?.closest("[data-slot=range]") ? focused.getAttribute("role") : null;
        }),
      )
      .toBe("combobox");
  });
});
