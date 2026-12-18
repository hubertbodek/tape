// Modal dialogs over a page that scrolls. The scroll lock keeps the scrollbar's gutter (scrollbar-gutter: stable) so
// the page does not shift, and the fixed backdrop cannot paint into the root's gutter: the gutter shows the canvas's
// background. Unless that background is dimmed too, the gutter is a bright strip beside the dimmed page.
import { describe, test, type Browser } from "@e2e-dev/web";
import { expect } from "e2e";
import { readFile } from "node:fs/promises";

/**
 * Lays a 10px strip at the right edge, painted with the canvas's background colour, over everything: what a
 * scrollbar's gutter shows (Chromium paints the root's gutter with that colour alone, never a background image).
 * Neither test browser keeps a real gutter (headless Chromium hides scrollbars; this WebKit drops the root's under the
 * lock), so the strip stands in for one.
 */
const paintGutter = (browser: Browser) =>
  browser.evaluate(() => {
    // CSS background propagation: html's background paints the canvas, or body's when html has none.
    const html = getComputedStyle(document.documentElement);
    const bare = html.backgroundColor === "rgba(0, 0, 0, 0)";
    const canvas = bare ? getComputedStyle(document.body) : html;
    // A popover shown last sits on top of the top layer, above the dialog and its backdrop.
    const strip = document.createElement("div");
    strip.popover = "manual";
    Object.assign(strip.style, {
      inset: "0 0 0 auto",
      width: "10px",
      height: "auto",
      margin: "0",
      padding: "0",
      border: "0",
      pointerEvents: "none",
      backgroundColor: canvas.backgroundColor,
    });
    document.body.append(strip);
    strip.showPopover();
    return null;
  });

/** Reads, in the page, one pixel of the screenshot at `png` in the gutter and one on the backdrop beside it. */
const sampleRightEdge = (browser: Browser, png: string) =>
  browser.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const g = canvas.getContext("2d")!;
    g.drawImage(img, 0, 0);
    const scale = img.width / innerWidth;
    // Near the bottom, clear of the header and the centred dialog; 30px in, clear of the backdrop blur's edge.
    const y = Math.round((innerHeight - 20) * scale);
    const at = (x: number) => [...g.getImageData(Math.round(x * scale), y, 1, 1).data].slice(0, 3);
    return { gutter: at(innerWidth - 5), beside: at(innerWidth - 30) };
  }, png);

describe("dialogs", () => {
  // Light only: dark's background (#0a0a0a) under the backdrop changes by one level, so its gutter never shows.
  test("the scrollbar's gutter dims with the page", async ({ app, browser, screen }) => {
    // The demo library scrolls in a window this short. A long library (?data=huge) shows the same, but opening a modal
    // over 1,000 cards takes seconds of script and style work.
    await browser.setViewport({ width: 1280, height: 400 });
    await app.open("/?data=demo");
    await screen.getByRole("link", "Search results flicker").waitFor();
    const scrolls = await browser.evaluate(() => document.documentElement.scrollHeight > innerHeight);

    await screen.getByRole("button", "Local AI titles").tap();
    await screen.getByRole("dialog", "Local AI titles").waitFor();
    // The backdrop fades in over 200 ms: wait for it, and for any other animation, to end. Not a poll on
    // getAnimations().length: WebKit keeps finished animations there until its next rendering update, which a loaded
    // machine delays for seconds.
    await browser.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))).then(() => null));
    await paintGutter(browser);
    const { gutter, beside } = await sampleRightEdge(browser, (await readFile(await app.screenshot("dialog-open"))).toString("base64"));

    expect(scrolls).toBe(true);
    // The largest difference over red, green and blue, out of 255.
    expect(Math.max(...gutter.map((channel, i) => Math.abs(channel - beside[i]!)))).toBeLessThanOrEqual(2);
  });
});
