// Screenshots: in the library beside recordings, and on their own page at /r/<id>. Each test runs on a daemon of
// its own (`own`): a screenshot adds the kind filter to the library, which would move the cards under the tests
// that share one.
import { expect } from "e2e";
import { CONTEXT_ROWS, HEIGHT, WIDTH, png } from "../fixtures/screenshot.ts";
import { captureBridge, countStreams, live, posted } from "./page.ts";
import { describe, test } from "./test.ts";

describe("screenshots in the library", () => {
  const cards = "[data-slot=card]";
  const filter = "[data-testid=library-kind]";

  test("a library of recordings only has no filter", async ({ browser, own }) => {
    await browser.goto(`${own.url}/`);
    await expect(browser.locator(cards)).toHaveCount(3);

    await expect(browser.locator(filter)).toHaveCount(0);
  });

  test("marks a screenshot's card and counts each kind", async ({ browser, own }) => {
    const id = await own.library.addScreenshot({ title: "Save failed" });
    await browser.goto(`${own.url}/`);

    await expect(browser.locator(`${cards}[data-kind=screenshot]:has(a[href="/r/${id}"])`)).toContainText(/screenshot/i);
    await expect(browser.locator(`${filter} button`)).toHaveText(["All 4", "Recordings 3", "Screenshots 1"]);
  });

  test("Screenshots shows only screenshots, and All brings the recordings back", async ({ browser, own, screen }) => {
    const id = await own.library.addScreenshot();
    await browser.goto(`${own.url}/`);
    await expect(browser.locator(cards)).toHaveCount(4);

    await screen.getByRole("button", /^Screenshots/).tap();

    await expect(browser.locator(cards)).toHaveCount(1);
    await expect(browser.locator(`${cards} a[href="/r/${id}"]`)).toHaveCount(1);
    await expect(screen.getByRole("button", /^Screenshots/)).toHaveAttribute("aria-pressed", "true");

    await screen.getByRole("button", /^All/).tap();

    await expect(browser.locator(cards)).toHaveCount(4);
  });

  test("Recordings hides the screenshot", async ({ browser, own, screen }) => {
    const id = await own.library.addScreenshot();
    await browser.goto(`${own.url}/`);
    await browser.locator(`a[href="/r/${id}"]`).waitFor();

    await screen.getByRole("button", /^Recordings/).tap();

    await expect(browser.locator(cards)).toHaveCount(3);
    await expect(browser.locator(`a[href="/r/${id}"]`)).toHaveCount(0);
  });

  test("a screenshot taken while the library is open shows without a reload", async ({ browser, own }) => {
    await browser.addInitScript(countStreams);
    await browser.goto(`${own.url}/`);
    await expect(browser.locator(cards)).toHaveCount(3);
    await live(browser);

    // The call Tape.app makes after a capture (Daemon.swift createScreenshot).
    const res = await fetch(`${own.url}/api/screenshots?mode=area&scale=2&scope=activeTab&app=Finder&capturedAtMs=${Date.now()}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png(WIDTH, HEIGHT)),
    });
    const { id } = (await res.json()) as { id: string };

    await expect(browser.locator(`${cards}[data-kind=screenshot] a[href="/r/${id}"]`)).toHaveCount(1);
    await expect(browser.locator(filter)).toHaveCount(1);
  });

  test("a card fetches its poster again after the editor's save", async ({ browser, own }) => {
    const id = await own.library.addScreenshot();
    await browser.addInitScript(countStreams);
    await browser.goto(`${own.url}/`);
    await browser.locator(`${cards}[data-kind=screenshot]`).waitFor();
    await live(browser);

    // The editor's save (Daemon.swift saveScreenshot): the picture may now hide what the poster on the card shows.
    await fetch(`${own.url}/api/recordings/${id}/image`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png(320, 200, [200, 40, 40])),
    });

    await expect(browser.locator(`${cards}[data-kind=screenshot] img`)).toHaveAttribute("src", `/api/recordings/${id}/poster.jpg?v=2`);
  });
});

describe("screenshot page", () => {
  const picture = "[data-testid=screenshot] img";
  /** The picture's pixel size once the page has loaded it. */
  const size = (browser: { evaluate<T>(fn: () => T): Promise<T> }) =>
    browser.evaluate(() => {
      const img = document.querySelector<HTMLImageElement>("[data-testid=screenshot] img");
      return img?.complete ? `${img.naturalWidth}x${img.naturalHeight}` : null;
    });

  test("shows the picture, and no player", async ({ browser, own }) => {
    const id = await own.library.addScreenshot();
    await browser.goto(`${own.url}/r/${id}`);

    await expect.poll(() => size(browser)).toBe(`${WIDTH}x${HEIGHT}`);
    await expect(browser.locator("video")).toHaveCount(0);
  });

  test("names the page that was in front", async ({ browser, own }) => {
    const id = await own.library.addScreenshot();
    await browser.goto(`${own.url}/r/${id}`);

    await expect(browser.locator("[data-testid=screenshot-page]")).toContainText("Settings");
  });

  test("lists the console errors and failed requests from before the picture", async ({ browser, own }) => {
    const id = await own.library.addScreenshot();
    await browser.goto(`${own.url}/r/${id}`);

    await expect(browser.locator("[data-event]")).toHaveCount(CONTEXT_ROWS);
    await expect(browser.locator("[data-event='network']").filter({ hasText: "500" })).toContainText(/1 s before/i);
    await expect(browser.locator("[data-testid=screenshot-context-summary]")).toHaveText(
      "2 console messages and 2 failed requests in the minutes before the screenshot.",
    );
  });

  test("a failed request opens to its bodies", async ({ browser, own }) => {
    const id = await own.library.addScreenshot();
    const row = browser.locator("[data-event='network']").filter({ hasText: "500" });
    const toggle = browser.locator("[data-event='network'] > button[aria-expanded]").filter({ hasText: "500" });
    await browser.goto(`${own.url}/r/${id}`);

    await toggle.tap();

    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(row).toContainText("db timeout");
  });

  test("shows the picture the editor saved without a reload", async ({ browser, own }) => {
    const id = await own.library.addScreenshot();
    await browser.addInitScript(countStreams);
    await browser.goto(`${own.url}/r/${id}`);
    await expect.poll(() => size(browser)).toBe(`${WIDTH}x${HEIGHT}`);
    await live(browser);

    // The editor's save (Daemon.swift saveScreenshot): a cropped picture.
    await fetch(`${own.url}/api/recordings/${id}/image`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png(320, 200, [200, 40, 40])),
    });

    await expect.poll(() => size(browser)).toBe("320x200");
    await expect(browser.locator(picture)).toHaveAttribute("src", `/api/recordings/${id}/image.png?v=2`);
  });

  test("saves a rename typed in the title", async ({ browser, own, screen }) => {
    const id = await own.library.addScreenshot();
    const title = screen.getByRole("textbox", "Screenshot title");
    await browser.goto(`${own.url}/r/${id}`);

    await title.fill("Save fails on Settings");
    await title.press("Enter");

    await expect
      .poll(async () => ((await (await fetch(`${own.url}/api/recordings/${id}`)).json()) as { title?: string }).title)
      .toBe("Save fails on Settings");
  });

  test("has no Edit button outside the Tape window", async ({ browser, own, screen }) => {
    const id = await own.library.addScreenshot();
    await browser.goto(`${own.url}/r/${id}`);
    await expect.poll(() => size(browser)).toBe(`${WIDTH}x${HEIGHT}`);

    await expect(screen.getByRole("button", "Edit")).toHaveCount(0);
  });

  test("Edit asks the Tape window for the editor on this screenshot", async ({ browser, own, screen }) => {
    const id = await own.library.addScreenshot();
    await browser.addInitScript(captureBridge);
    await browser.goto(`${own.url}/r/${id}`);

    await screen.getByRole("button", "Edit").tap();

    await expect.poll(async () => (await posted(browser)).find((m) => m.type === "editScreenshot")?.id).toBe(id);
  });
});

describe("screenshot shortcut in Settings", () => {
  const shortcut = "[data-testid=capture-hotkey]";

  test("is not offered outside the Tape window", async ({ browser, own, screen }) => {
    await browser.goto(`${own.url}/settings`);
    await screen.getByRole("heading", "Settings").waitFor();

    await expect(browser.locator("[data-testid=settings-screenshots]")).toHaveCount(0);
  });

  test("shows the shortcut the app holds", async ({ browser, own }) => {
    await browser.addInitScript(captureBridge);
    await browser.goto(`${own.url}/settings`);

    await expect(browser.locator(shortcut)).toHaveText("⌃⌥⌘S");
  });

  test("Change… takes the next shortcut, and Reset returns to the standard one", async ({ browser, own, screen }) => {
    await browser.addInitScript(captureBridge);
    await browser.goto(`${own.url}/settings`);
    await expect(browser.locator(shortcut)).toHaveText("⌃⌥⌘S");
    await expect(screen.getByRole("button", "Reset")).toBeDisabled();

    await screen.getByRole("button", "Change…").tap();

    await expect(browser.locator(shortcut)).toHaveText("⌥⇧4");

    await screen.getByRole("button", "Reset").tap();

    await expect(browser.locator(shortcut)).toHaveText("⌃⌥⌘S");
  });
});
