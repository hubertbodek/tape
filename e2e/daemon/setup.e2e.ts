// The setup page's model rows. Their states arrive three ways: the report the page polls every 2 s, the stream, and
// the Download button's answer. A newer state must never give way to an older one.
import { expect } from "e2e";
import { describe, test } from "./test.ts";

type Model = { id: string; status: string; bytes: number; total?: number; error?: string };
type Report = { models: Model[] };

describe("setup", () => {
  test("a poll sent before Download does not bring the failed download back", async ({ app, browser, screen }) => {
    // The daemon's own report, with the Whisper model in the state each step needs.
    let real: Report | undefined;
    const whisper = (patch: Partial<Model>): Report => ({
      ...real!,
      models: real!.models.map((m) => {
        if (m.id !== "whisper") return m;
        const { total: _total, error: _error, ...rest } = m;
        return { ...rest, bytes: 0, ...patch };
      }),
    });
    const failed = () => whisper({ status: "failed", error: "checksum mismatch" });
    const downloading = () => whisper({ status: "downloading", bytes: 1024, total: 2048 });

    // The first poll finds the last download failed; the second is held until Download was pressed, then answers with
    // that older state; every later one finds the download running.
    let polls = 0;
    let heldDone = false;
    let laterAnswered = false;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    await browser.route(/\/api\/setup$/, async (route) => {
      real ??= await (await route.fetch()).json<Report>();
      const n = ++polls;
      if (n === 2) await released;
      await route.fulfill({ json: n <= 2 ? failed() : downloading() });
      if (n === 2) heldDone = true;
      if (n >= 3) laterAnswered = true;
    });
    await browser.route({ method: "POST", url: /\/api\/models\/download$/ }, (route) => route.fulfill({ json: downloading().models }));

    await app.open("/setup");
    const row = browser.locator("[data-model='whisper']");
    await expect(row).toHaveAttribute("data-status", "failed");
    await expect.poll(() => polls).toBe(2);
    await browser.evaluate(() => {
      const w = window as unknown as { __statuses: string[] };
      const row = document.querySelector("[data-model='whisper']")!;
      w.__statuses = [];
      new MutationObserver(() => w.__statuses.push(row.getAttribute("data-status")!)).observe(row, { attributes: true });
      return null;
    });

    await screen.getByRole("button", /^Download/).tap();
    await expect(row).toHaveAttribute("data-status", "downloading");
    release();
    // The held poll is answered, and a later one too: the held one had its chance to land.
    await expect.poll(() => heldDone && laterAnswered).toBe(true);
    await expect(row).toHaveAttribute("data-status", "downloading");

    const statuses = await browser.evaluate(() => (window as unknown as { __statuses: string[] }).__statuses);
    expect(statuses).toEqual(["downloading"]);
  });
});
