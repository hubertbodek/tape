// The library at /, and the Local AI titles dialog over it (/titles). Other tests add recordings to the same
// library at the same time, so each test finds its own card by its link, or asks for a daemon of its own (`own`).
import { expect } from "e2e";
import { countStreams, dropped, dropZone, live, refBase, stored, streams } from "./page.ts";
import { describe, test } from "./test.ts";

describe("library", () => {
  const card = (id: string) => `a[href="/r/${id}"]`;

  test("lists the recording", async ({ app, browser, recording }) => {
    await app.open("/");

    await expect(browser.locator(card(recording))).toHaveCount(1);
  });

  test("shows a rename without a reload", async ({ app, browser, request, recording }) => {
    const title = `Listed live ${recording}`;
    await browser.addInitScript(countStreams);
    await app.open("/");
    await browser.locator(card(recording)).waitFor();
    await live(browser);

    await request.patch(`/api/recordings/${recording}`, { json: { title } });

    await expect(browser.locator(card(recording))).toHaveText(title);
  });

  test("opens one /api/stream connection", async ({ app, browser, request, recording }) => {
    const title = `Streamed ${recording}`;
    await browser.addInitScript(countStreams);
    await app.open("/");
    await browser.locator(card(recording)).waitFor();
    await live(browser);

    // Something the stream delivers, so every component that reads it has had its chance to connect.
    await request.patch(`/api/recordings/${recording}`, { json: { title } });
    await browser.locator(card(recording)).filter({ hasText: title }).waitFor();

    expect(await streams(browser)).toBe(1);
  });

  test("Copy ref confirms on the button and copies the recording's tape:// ref", async ({ app, browser, request, recording }) => {
    const button = browser
      .locator("[data-slot=card]")
      .filter({ has: browser.locator(card(recording)) })
      .getByRole("button", "Copy ref for an agent");
    const { ref } = await stored(request, recording);
    await app.open("/");

    await button.tap();

    // The label swaps to "Copied" in place; the live region says it to a screen reader.
    await expect(browser.locator(`[data-slot=card]:has(${card(recording)}) [aria-live]`)).toHaveText("Copied");
    expect(ref).toMatch(/^tape:\/\//);
    expect(await browser.evaluate(() => navigator.clipboard.readText())).toBe(ref);
  });

  test("Move to Trash removes that recording and keeps the others", async ({ app, browser, request, services, recording }) => {
    // Added after `recording`, so newest-first it shows before it: the test deletes the second card shown.
    const other = await services[browser.name as "chromium" | "webkit"].add();
    const target = browser.locator(`[data-slot=card]:has(${card(recording)})`);
    await app.open("/");
    await browser.locator(card(other)).waitFor();

    await target.hover();
    await target.getByRole("button", "Move to Trash").tap();

    await expect(browser.locator(card(recording))).toHaveCount(0);
    // The card goes at once (an optimistic update), before the daemon has answered the DELETE.
    await expect.poll(async () => (await request.get(`/api/recordings/${recording}`)).status).toBe(404);
    await expect(browser.locator(card(other))).toHaveCount(1);
  });

  test("dragging a card carries its tape:// ref", async ({ browser, own }) => {
    // A library of its own: on the shared one, a recording another test adds can shift the grid under the pointer
    // between finding the card and pressing on it.
    const id = await own.library.add();
    const { ref } = await stored({ get: (path) => fetch(`${own.url}${path}`) }, id);
    await browser.goto(`${own.url}/`);
    await browser.locator(card(id)).waitFor();
    await dropZone(browser);

    await browser.locator(`[data-slot=card]:has(${card(id)})`).dragTo(browser.locator("#e2e-drop-zone"));

    await expect.poll(() => dropped(browser)).toBe(ref);
  });
});

describe("library search", () => {
  test("a hit copies the ref of the exact event that matched", async ({ browser, screen, own }) => {
    // A library of its own: on the shared one, every other test's copy of the recording matches too.
    const id = await own.library.add();
    const read = (path: string) => fetch(`${own.url}${path}`);
    const { ref } = await stored({ get: read }, id);
    const events = (await (await read(`/api/recordings/${id}/events`)).json()) as Array<{ kind: string; index: number; message?: string }>;
    const failed = events.find((e) => e.kind === "console" && e.message === "Save failed: db timeout")!;
    const exact = `${refBase(ref)}#${failed.index}`;
    await browser.goto(`${own.url}/`);
    await screen.getByRole("searchbox", "Search recordings").fill("db timeout");

    await screen.getByRole("button", `Copy ${exact}`).tap();

    await expect.poll(() => browser.evaluate(() => navigator.clipboard.readText())).toBe(exact);
  });
});

describe("Local AI titles", () => {
  const dialog = "Local AI titles";

  test("shows the engine and that recordings never leave the Mac", async ({ app, screen }) => {
    await app.open("/titles");

    await expect(screen.getByRole("dialog", dialog).getByText(/public weights only/i)).toBeVisible();
    // library.ts turns Apple FoundationModels and Ollama off, so the engine is always the basic one.
    await expect(screen.getByRole("dialog", dialog)).toContainText("Basic fallback");
  });

  test("shares the library's one /api/stream", async ({ app, browser, screen, recording }) => {
    await browser.addInitScript(countStreams);
    await app.open("/");
    await browser.locator(`a[href="/r/${recording}"]`).waitFor();

    await screen.getByRole("button", "Local AI titles").tap();
    await screen
      .getByRole("dialog", dialog)
      .getByText(/public weights only/i)
      .waitFor();

    expect(await streams(browser)).toBe(1);
  });

  test("Copy prompt confirms on the button and copies the setup prompt", async ({ app, browser, request, screen }) => {
    const button = screen.getByRole("dialog", dialog).getByRole("button", "Copy prompt");
    const { setup } = (await (await request.get("/api/titles")).json()) as { setup: { agentPrompt: string } };
    await app.open("/titles");

    await button.tap();

    // Only the button clicked says "Copied" (the dialog's other Copy button stays silent).
    await expect(browser.locator("[data-testid=local-titles] [aria-live]").filter({ hasText: "Copied" })).toHaveCount(1);
    expect(setup.agentPrompt).toContain("gemma3:4b");
    expect(await browser.evaluate(() => navigator.clipboard.readText())).toBe(setup.agentPrompt);
  });
});
