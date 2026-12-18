// Back and Forward in the Tape window's header, against a stand-in for the Swift bridge (page.ts windowBridge). The
// app opens /setup and /doctor (menu, tape://) with a full load, so the tests do too; in-page links push onto the
// same history. Clicking through the real window, ⌘[ / ⌘] and the swipe are a human step.
import type { Browser } from "@e2e-dev/web";
import type { Screen } from "e2e";
import { expect } from "e2e";
import { windowBridge } from "./page.ts";
import { describe, test } from "./test.ts";

/** Waits until the header shows Back and Forward enabled or disabled as given. */
async function buttons(screen: Screen, back: boolean, forward: boolean) {
  await screen.getByRole("button", "Back", { disabled: !back }).waitFor();
  await screen.getByRole("button", "Forward", { disabled: !forward }).waitFor();
}

describe("window header", () => {
  const SETUP = "Set up Tape";
  const DOCTOR = "Doctor";
  const LIBRARY = "Recordings";

  test.beforeEach(async ({ browser }) => {
    await browser.setViewport({ width: 1280, height: 360 });
    await browser.addInitScript(windowBridge);
  });

  test("Back and Forward start disabled", async ({ app, browser, screen, recording }) => {
    await app.open("/");

    await browser.locator(`a[href="/r/${recording}"]`).waitFor();

    await expect(screen.getByRole("button", "Back")).toBeDisabled();
    await expect(screen.getByRole("button", "Forward")).toBeDisabled();
  });

  test("opening a recording enables Back", async ({ app, browser, screen, recording }) => {
    await app.open("/");

    await browser.locator(`a[href="/r/${recording}"]`).tap();
    await browser.locator("[data-event]").first().waitFor();

    await expect(browser).toHaveURL(`/r/${recording}`);
    await expect(screen.getByRole("button", "Back")).toBeEnabled();
    await expect(screen.getByRole("button", "Forward")).toBeDisabled();
  });

  test("Back returns to the library at its scroll position", async ({ browser, screen, own }) => {
    // A library of its own: on the shared one, other tests' recordings and renames reach this page and move the cards
    // under the scroll position.
    const cards = browser.locator('main a[href^="/r/"]');
    await browser.goto(`${own.url}/`);
    await cards.nth(2).waitFor();
    // Scrolled down the library, so going back has a position to return to.
    const listY = await browser.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      return Math.round(window.scrollY);
    });
    if (listY <= 0) throw new Error("the library does not scroll at this height");
    // The last card is the one in view down there: a tap on a card out of view would scroll the library first.
    await cards.last().tap();
    await buttons(screen, true, false);

    await screen.getByRole("button", "Back").tap();

    await expect(browser).toHaveURL(`${own.url}/`);
    await expect(screen.getByRole("heading", LIBRARY)).toBeVisible();
    await expect.poll(() => browser.evaluate(() => Math.round(window.scrollY))).toBe(listY);
    await expect(screen.getByRole("button", "Back")).toBeDisabled();
    await expect(screen.getByRole("button", "Forward")).toBeEnabled();
  });

  test("Forward returns to the recording", async ({ app, browser, screen, recording }) => {
    await app.open("/");
    await browser.locator(`a[href="/r/${recording}"]`).tap();
    await buttons(screen, true, false);
    await screen.getByRole("button", "Back").tap();
    await buttons(screen, false, true);

    await screen.getByRole("button", "Forward").tap();

    await expect(browser).toHaveURL(`/r/${recording}`);
    await expect(browser.locator("[data-event]").first()).toBeVisible();
    await expect(screen.getByRole("button", "Back")).toBeEnabled();
    await expect(screen.getByRole("button", "Forward")).toBeDisabled();
  });

  /** Library → recording (in-page) → /setup (full load) → library (in-page) → /doctor (full load). */
  async function walkToDoctor(
    { app, browser, screen }: { app: { open(path: string): Promise<void> }; browser: Browser; screen: Screen },
    id: string,
  ) {
    await app.open("/");
    await browser.locator(`a[href="/r/${id}"]`).tap();
    await browser.locator("[data-event]").first().waitFor();
    await browser.goto("/setup");
    await screen.getByRole("heading", SETUP).waitFor();
    await buttons(screen, true, false);
    await screen.getByRole("button", "Library").tap();
    await screen.getByRole("heading", LIBRARY).waitFor();
    await buttons(screen, true, false);
    await browser.goto("/doctor");
    await screen.getByRole("heading", DOCTOR).waitFor();
    await buttons(screen, true, false);
  }

  /** From /doctor, Back to the library, then Back to /setup. */
  async function backToSetup({ browser, screen }: { browser: Browser; screen: Screen }) {
    await screen.getByRole("button", "Back").tap();
    await browser.waitForURL(/\/$/);
    await screen.getByRole("heading", LIBRARY).waitFor();
    await buttons(screen, true, true);
    await screen.getByRole("button", "Back").tap();
    await browser.waitForURL(/\/setup$/);
    await screen.getByRole("heading", SETUP).waitFor();
    await buttons(screen, true, true);
  }

  test("Back walks from /doctor through the library and /setup to the recording, each page rendered", async ({
    app,
    browser,
    screen,
    recording,
  }) => {
    await walkToDoctor({ app, browser, screen }, recording);

    await backToSetup({ browser, screen });
    await screen.getByRole("button", "Back").tap();

    await expect(browser).toHaveURL(`/r/${recording}`);
    await expect(browser.locator("[data-event]").first()).toBeVisible();
    await expect(screen.getByRole("button", "Back")).toBeEnabled();
    await expect(screen.getByRole("button", "Forward")).toBeEnabled();
  });

  test("Forward walks from the recording through /setup and the library to /doctor, each page rendered", async ({
    app,
    browser,
    screen,
    recording,
  }) => {
    await walkToDoctor({ app, browser, screen }, recording);
    await backToSetup({ browser, screen });
    await screen.getByRole("button", "Back").tap();
    await browser.locator("[data-event]").first().waitFor();
    await buttons(screen, true, true);

    await screen.getByRole("button", "Forward").tap();
    await browser.waitForURL(/\/setup$/);
    await screen.getByRole("heading", SETUP).waitFor();
    await buttons(screen, true, true);
    await screen.getByRole("button", "Forward").tap();
    await browser.waitForURL(/\/$/);
    await screen.getByRole("heading", LIBRARY).waitFor();
    await buttons(screen, true, true);
    await screen.getByRole("button", "Forward").tap();

    await expect(browser).toHaveURL("/doctor");
    await expect(screen.getByRole("heading", DOCTOR)).toBeVisible();
    await expect(screen.getByRole("button", "Back")).toBeEnabled();
    await expect(screen.getByRole("button", "Forward")).toBeDisabled();
  });
});
