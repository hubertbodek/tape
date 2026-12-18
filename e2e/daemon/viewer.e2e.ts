// The viewer, as a person opens the pasted link /r/<id>.
import { expect } from "e2e";
import { EVENTS, TRANSCRIPT } from "../fixtures/recording.ts";
import { countStreams, dropped, dropZone, live, refBase, stored, streams } from "./page.ts";
import { recordSeeks, seekedTo, seeks, videoReady } from "./player.ts";
import { describe, test } from "./test.ts";

const tokensLabel = "[data-testid=ref-tokens]";
const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
/** The viewer's label for a count, ~1.3k tokens, in any case: the tag style shows it in capitals. */
const shownTokens = (n: number) => new RegExp(`^~${compactNumber.format(n).toLowerCase().replace(".", "\\.")} tokens$`, "i");
/** What the daemon counts for the recording's ref. */
const refTokens = async (request: { get(url: string): Promise<{ json(): Promise<unknown> }> }, id: string) =>
  ((await (await request.get(`/api/recordings/${id}/tokens`)).json()) as { tokens: number }).tokens;

describe("viewer", () => {
  const titleBox = "Recording title";

  test("renders a row per event and per voiceover line", async ({ app, browser, recording }) => {
    await app.open(`/r/${recording}`);

    await expect(browser.locator("[data-event]")).toHaveCount(EVENTS.length + TRANSCRIPT.length);
  });

  test("shows the failed request", async ({ app, browser, recording }) => {
    await app.open(`/r/${recording}`);

    await expect(browser.locator("[data-event='network']").filter({ hasText: "500" })).toHaveCount(1);
  });

  test("shows the tab switches", async ({ app, browser, recording }) => {
    await app.open(`/r/${recording}`);

    await expect(browser.locator("[data-event='tab']").filter({ hasText: "Switched to" })).toHaveCount(2);
  });

  test("shows a rename from outside without a reload", async ({ app, browser, request, screen, recording }) => {
    const title = `Renamed outside ${recording}`;
    await browser.addInitScript(countStreams);
    await app.open(`/r/${recording}`);
    await live(browser);

    await request.patch(`/api/recordings/${recording}`, { json: { title } });

    await expect(screen.getByRole("textbox", titleBox)).toHaveValue(title);
  });

  test("tab title follows a rename from outside", async ({ app, browser, request, recording }) => {
    const title = `Renamed outside ${recording}`;
    await browser.addInitScript(countStreams);
    await app.open(`/r/${recording}`);
    await live(browser);

    await request.patch(`/api/recordings/${recording}`, { json: { title } });

    await expect(browser).toHaveTitle(`${title} · Tape`);
  });

  test("opens one /api/stream connection", async ({ app, browser, request, screen, recording }) => {
    const title = `Streamed ${recording}`;
    await browser.addInitScript(countStreams);
    await app.open(`/r/${recording}`);
    await browser.locator("[data-event]").first().waitFor();
    await live(browser);

    // Something the stream delivers, so every component that reads it has had its chance to connect.
    await request.patch(`/api/recordings/${recording}`, { json: { title } });
    await screen.getByDisplayValue(title).waitFor();

    expect(await streams(browser)).toBe(1);
  });

  test("the header shows what the copied ref costs an agent, in tokens", async ({ app, browser, request, recording }) => {
    const tokens = await refTokens(request, recording);

    await app.open(`/r/${recording}`);

    expect(tokens).toBeGreaterThan(100);
    await expect(browser.locator(tokensLabel)).toHaveText(shownTokens(tokens));
  });

  test("the token count follows a rename from outside", async ({ app, browser, request, recording }) => {
    const before = await refTokens(request, recording);
    await browser.addInitScript(countStreams);
    await app.open(`/r/${recording}`);
    await browser.locator(tokensLabel).waitFor();
    await live(browser);

    // get_recording starts with the title, so a long one costs more; the stream brings the new count.
    await request.patch(`/api/recordings/${recording}`, { json: { title: "word ".repeat(150).trim() } });

    await expect.poll(() => refTokens(request, recording)).toBeGreaterThan(before + 20);
    await expect(browser.locator(tokensLabel)).toHaveText(shownTokens(await refTokens(request, recording)));
  });

  test("saves a rename typed in the title", async ({ app, request, screen, recording }) => {
    const typed = `Renamed in viewer ${recording}`;
    const title = screen.getByRole("textbox", titleBox);
    await app.open(`/r/${recording}`);

    await title.fill(typed);
    await title.press("Enter");

    await expect.poll(async () => (await stored(request, recording)).title).toBe(typed);
  });

  test("keeps the saved title in the field", async ({ app, browser, screen, recording }) => {
    const typed = `Renamed in viewer ${recording}`;
    const title = screen.getByRole("textbox", titleBox);
    await app.open(`/r/${recording}`);
    await title.fill(typed);

    await title.press("Enter");
    // The toast comes from the rename's onSuccess, after the mutation has refetched the recording: a stale overwrite
    // of the field would show by now. The toast itself: a live region announces the same text, at times at once.
    await screen.getByRole("listitem", "Title saved").waitFor();

    await expect(title).toHaveValue(typed);
  });

  test("an event row's copy button and drag both carry its tape://…#<index> ref", async ({ app, browser, request, screen, recording }) => {
    const { ref } = await stored(request, recording);
    const row = browser.locator("[data-event='network']").filter({ hasText: "500" });
    await app.open(`/r/${recording}`);
    const index = (await row.getAttribute("data-key"))?.slice(1);
    const rowRef = `${refBase(ref)}#${index}`;
    await expect(row).toHaveAttribute("data-ref", rowRef);

    await row.hover();
    await screen.getByRole("button", `Copy ${rowRef}`).tap();
    await expect.poll(() => browser.evaluate(() => navigator.clipboard.readText())).toBe(rowRef);

    await dropZone(browser);
    await browser.locator(`[data-key="e${index}"] > button`).dragTo(browser.locator("#e2e-drop-zone"));
    await expect.poll(() => dropped(browser)).toBe(rowRef);
  });

  test("/open?ref=…/@0:05 opens the recording at 0:05", async ({ app, browser, request, recording }) => {
    const { ref } = await stored(request, recording);
    const moment = `${refBase(ref)}/@0:05`;
    // Where the viewer seeks, not where the video then reports it is (player.ts recordSeeks).
    await browser.addInitScript(recordSeeks);

    await app.open(`/open?ref=${encodeURIComponent(moment)}`);

    expect(await videoReady(browser)).toBe(true);
    await seekedTo(browser, 5);
  });

  test("/open?ref=…/@0:07.050-0:07.300 opens the recording with that range selected, to the millisecond", async ({
    app,
    browser,
    request,
    recording,
    screen,
  }) => {
    const { ref } = await stored(request, recording);
    // The 500 from the save at 7.05 s and the console error at 7.3 s: one second, so the ends keep milliseconds.
    const range = `${refBase(ref)}/@0:07.050-0:07.300`;
    await browser.addInitScript(recordSeeks);

    await app.open(`/open?ref=${encodeURIComponent(range)}`);

    await expect(screen.getByRole("combobox", "Start")).toContainText("0:07.050");
    await expect(screen.getByRole("combobox", "End")).toContainText("0:07.300");
    await expect(browser.locator("[data-slot=range-ref]")).toHaveText(range);
    await expect(browser.locator("[data-event][data-in-range]")).toHaveCount(2);
    expect(await videoReady(browser)).toBe(true);
    await seekedTo(browser, 7.05);
  });

  test("/open?ref=…#<index> seeks to that event and expands its row", async ({ app, browser, request, recording }) => {
    const { ref } = await stored(request, recording);
    await app.open(`/r/${recording}`);
    const index = (await browser.locator("[data-event='network']").filter({ hasText: "500" }).getAttribute("data-key"))?.slice(1);
    await app.open("/");
    await browser.addInitScript(recordSeeks);

    await app.open(`/open?ref=${encodeURIComponent(`${refBase(ref)}#${index}`)}`);

    await expect(browser.locator(`[data-key="e${index}"] > button`)).toHaveAttribute("aria-expanded", "true");
    expect(await videoReady(browser)).toBe(true);
    // The save request is at 7.05 s; the viewer lands 0.3 s before it, so the click that sent it shows too.
    await expect.poll(async () => Math.abs(((await seeks(browser)).at(-1) ?? 0) - 6.75) < 0.6).toBe(true);
  });

  test("#<index> scrolls the side panel to that event's row", async ({ app, browser, recording }) => {
    // Short enough that the panel scrolls: the last tab switch (0:14) starts below its fold.
    await browser.setViewport({ width: 1440, height: 420 });
    const inView = (k: string) =>
      browser.evaluate((k: string) => {
        const box = document.querySelector(".v-panel [role=tabpanel]")!.getBoundingClientRect();
        const row = document.querySelector(`.v-panel [data-key="${k}"]`)?.getBoundingClientRect();
        return !!row && row.top >= box.top && row.bottom <= box.bottom;
      }, k);
    await app.open(`/r/${recording}`);
    const key = (await browser.locator("[data-event='tab']").last().getAttribute("data-key"))!;
    expect(await inView(key)).toBe(false);
    await app.open("/");

    await app.open(`/r/${recording}#${key.slice(1)}`);

    await expect.poll(() => inView(key)).toBe(true);
  });
});
