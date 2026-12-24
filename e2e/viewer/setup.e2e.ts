// First-run setup across the relaunch that a screen recording grant forces. The app keeps opening on /setup until
// the page says it is finished or skipped, and Settings and the library lead back to it. Runs against a stand-in for
// the Swift bridge that keeps every message the page posts. That the app then opens on /setup after a real relaunch
// is a human step. Datasets: `demo` has every step done (the browser has no permissions to check), `worst` has the
// model downloading and no extension, `empty` has no extension either.
import type { Browser } from "@e2e-dev/web";
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

/** The Tape window's message bridge, without the query half, so the page treats macOS permissions as unknown. */
function bridge() {
  const w = window as unknown as Record<string, unknown>;
  const posted: unknown[] = [];
  w.__posted = posted;
  w.tapeNative = Object.freeze({ version: "e2e" });
  w.webkit = { messageHandlers: { tape: { postMessage: (m: unknown) => posted.push(m) } } };
}

/** What the page asked the app to do, without the header's `titlebar` reports. */
const posted = (browser: Browser) =>
  browser.evaluate(() => (window as unknown as { __posted: { type: string }[] }).__posted.filter((m) => m.type !== "titlebar"));

describe("setup across a relaunch", () => {
  test("Skip for now tells the app setup is done", async ({ app, browser, screen }) => {
    await browser.addInitScript(bridge);
    await app.open("/setup?data=worst");

    await screen.getByRole("button", "Skip for now").tap();

    await expect.poll(() => posted(browser)).toEqual([{ type: "setupDone" }]);
  });

  test("an unfinished setup leaves the app opening on it", async ({ app, browser, screen }) => {
    await browser.addInitScript(bridge);
    await app.open("/setup?data=worst");

    await screen.getByRole("button", "Skip for now").waitFor();

    expect(await posted(browser)).toEqual([]);
  });

  test("a finished setup tells the app", async ({ app, browser }) => {
    await browser.addInitScript(bridge);

    await app.open("/setup?data=demo");

    await expect.poll(() => posted(browser)).toEqual([{ type: "setupDone" }]);
  });

  test("the doctor leaves setup to the app", async ({ app, browser, screen }) => {
    await browser.addInitScript(bridge);
    await app.open("/doctor?data=demo");

    await screen.getByRole("button", "Library").tap();

    await expect(screen.getByRole("heading", "Recordings")).toBeVisible();
    expect(await posted(browser)).toEqual([]);
  });
});

describe("the way back to setup", () => {
  test("Settings opens the doctor", async ({ app, browser, screen }) => {
    await app.open("/settings?data=demo");

    await screen.getByRole("button", "Open Doctor").tap();

    await expect(screen.getByRole("heading", "Doctor")).toBeVisible();
    expect(await browser.evaluate(() => location.pathname)).toBe("/doctor");
  });

  test("with no extension connected, the library header opens the doctor", async ({ app, browser, screen }) => {
    await app.open("/?data=empty");

    await screen.getByRole("link", "No browser extension connected").tap();

    await expect(screen.getByRole("heading", "Doctor")).toBeVisible();
    expect(await browser.evaluate(() => location.pathname)).toBe("/doctor");
  });
});
