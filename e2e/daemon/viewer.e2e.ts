// The viewer, as a person opens the pasted link /r/<id>.
import { expect } from "e2e";
import { EVENTS, TRANSCRIPT } from "../fixtures/recording.ts";
import { countStreams, live, stored, streams } from "./page.ts";
import { describe, test } from "./test.ts";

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

    await Promise.all([browser.waitForResponse({ method: "PATCH", url: `**/api/recordings/${recording}` }), title.press("Enter")]);
    // The tab title comes from the server's data: once it shows the rename, a refetch or stream update has had its
    // chance to overwrite the field with something stale.
    await expect(browser).toHaveTitle(`${typed} · Tape`);

    await expect(title).toHaveValue(typed);
  });
});
