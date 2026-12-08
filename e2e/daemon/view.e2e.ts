// View modes (design in issue #9): theater, side panel, tape sizes, the expanded tape, captions, the shortcut sheet,
// the Failed filter and full screen. Each mode keeps its own panel and tape size.
import type { Browser } from "@e2e-dev/web";
import { expect } from "e2e";
import { EVENTS, TRANSCRIPT } from "../fixtures/recording.ts";
import { countStreams, live } from "./page.ts";
import { blur, layout, player, recordSeeks, seeks, videoReady, type Layout } from "./player.ts";
import { describe, test } from "./test.ts";

/** Presses a page shortcut, then waits until the layout shows what it should. */
async function key(browser: Browser, k: string, until: (l: Layout) => boolean): Promise<void> {
  await browser.keyboard.press(k);
  await expect.poll(async () => until(await layout(browser))).toBe(true);
}

/** Puts the video at `s` seconds (the caption segment runs 0.6–3.4 s). */
const seek = (browser: Browser, s: number) =>
  browser.evaluate((t: number) => {
    document.querySelector("video")!.currentTime = t;
    return null;
  }, s);

/**
 * In the next frame: the CSS animations running on elements matched by `selector` (or inside them, with `closest`),
 * and whether a dialog is open, so "no animation" cannot pass because nothing happened yet.
 */
const animationsNextFrame = (browser: Browser, selector: string) =>
  browser.evaluate(
    (sel: string) =>
      new Promise<{ anims: number; present: boolean }>((done) =>
        requestAnimationFrame(() =>
          done({
            anims: document
              .getAnimations()
              .filter((a) => a instanceof CSSAnimation && !!((a.effect as KeyframeEffect).target as Element | null)?.closest(sel)).length,
            // The dialog itself: other [data-slot^=dialog] parts (the trigger) stay on the page.
            present: !!document.querySelector("[role=dialog]"),
          }),
        ),
      ),
    selector,
  );

/** The full-screen controls: idle flag, opacity and the picture's cursor. */
const controls = (browser: Browser) =>
  browser.evaluate(() => ({
    idle: "idle" in document.querySelector<HTMLElement>(".viewer")!.dataset,
    opacity: getComputedStyle(document.querySelector(".v-ctl")!).opacity,
    cursor: getComputedStyle(document.querySelector("video")!).cursor,
  }));

const isIdle = (c: Awaited<ReturnType<typeof controls>>) => c.idle && c.opacity === "0" && c.cursor === "none";

/** Clicks at a point of the page. */
async function clickAt(browser: Browser, x: number, y: number) {
  await browser.mouse.move(x, y);
  await browser.mouse.down();
  await browser.mouse.up();
}

/** Opens the expanded tape at full zoom, so it scrolls. */
async function zoomedDock(browser: Browser) {
  await key(browser, "e", (l) => l.dock && !!l.range);
  for (let i = 0; i < 8; i++) await browser.keyboard.press("=");
  await expect.poll(async () => (await layout(browser)).range).toContain(" of ");
}

const THEATER = (l: Layout) => l.mode === "theater";
const DEFAULT = (l: Layout) => l.mode === "default";
const FULL = (l: Layout) => l.full && l.mode === "full";

describe("view modes", () => {
  test.beforeEach(async ({ app, browser, recording }) => {
    // Two tests rename the recording from outside, so the stream must be connected before they PATCH.
    await browser.addInitScript(countStreams);
    await app.open(`/r/${recording}`);
    if (!(await videoReady(browser))) throw new Error("the video did not load");
    await live(browser);
    await blur(browser);
  });

  describe("theater and side panel", () => {
    test("T switches to theater: the title moves to the header and the side panel closes", async ({
      browser,
      recording,
      request,
      screen,
    }) => {
      const title = "Theater check";
      await request.patch(`/api/recordings/${recording}`, { json: { title } });
      await expect(screen.getByRole("textbox", "Recording title")).toHaveValue(title);
      await blur(browser);

      await key(browser, "t", THEATER);

      expect(await layout(browser)).toMatchObject({ mode: "theater", panel: false });
      expect(await browser.evaluate(() => document.querySelector(".v-hdr")?.textContent ?? "")).toContain(title);
    });

    test("T in theater goes back to the default view with its side panel open", async ({ browser }) => {
      await key(browser, "t", THEATER);

      await key(browser, "t", DEFAULT);

      expect(await layout(browser)).toMatchObject({ mode: "default", panel: true });
    });

    test("P toggles the side panel, and each mode remembers its own", async ({ browser }) => {
      const steps: string[] = [];
      for (const [k, mode] of [
        ["p", "default"],
        ["t", "theater"],
        ["p", "theater"],
        ["t", "default"],
      ] as const) {
        const before = await layout(browser);
        await browser.keyboard.press(k);
        // P flips the panel; T changes the mode. Either way, wait for the step to land.
        await expect
          .poll(async () => {
            const l = await layout(browser);
            return l.mode === mode && (k === "t" || l.panel !== before.panel);
          })
          .toBe(true);
        const l = await layout(browser);
        steps.push(`${l.mode}:${l.panel}`);
      }

      await key(browser, "p", (l) => l.panel);

      expect(steps).toEqual(["default:false", "theater:false", "theater:true", "default:false"]);
      expect((await layout(browser)).panel).toBe(true);
    });
  });

  describe("tape size", () => {
    test("the tape size buttons switch the TapeStrip to bar", async ({ browser, screen }) => {
      await screen.getByRole("radio", "Tape: tracks").tap();
      await expect.poll(async () => (await layout(browser)).tape).toBe("tracks");

      await screen.getByRole("radio", "Tape: bar").tap();

      await expect.poll(async () => (await layout(browser)).tape).toBe("bar");
      expect((await layout(browser)).strip).toBe("bar");
    });

    test("the tape size buttons switch the TapeStrip to tracks", async ({ browser, screen }) => {
      await screen.getByRole("radio", "Tape: bar").tap();
      await expect.poll(async () => (await layout(browser)).tape).toBe("bar");

      await screen.getByRole("radio", "Tape: tracks").tap();

      await expect.poll(async () => (await layout(browser)).tape).toBe("tracks");
      expect((await layout(browser)).strip).toBe("tracks");
    });

    test("arrows on a focused tape size move the choice and do not seek", async ({ browser, screen }) => {
      const tracks = screen.getByRole("radio", "Tape: tracks");
      await tracks.tap();
      await expect.poll(async () => (await layout(browser)).tape).toBe("tracks");
      await tracks.focus();
      await browser.evaluate(recordSeeks);

      await browser.keyboard.press("ArrowLeft");

      await expect.poll(async () => (await layout(browser)).tape).toBe("bar");
      expect(await seeks(browser)).toEqual([]);
    });

    test("each mode remembers its own tape size", async ({ browser, screen }) => {
      await screen.getByRole("radio", "Tape: tracks").tap();
      await expect.poll(async () => (await layout(browser)).tape).toBe("tracks");
      await key(browser, "t", THEATER);
      await screen.getByRole("radio", "Tape: bar").tap();
      await expect.poll(async () => (await layout(browser)).tape).toBe("bar");
      await blur(browser);

      await key(browser, "t", DEFAULT);
      const inDefault = (await layout(browser)).tape;
      await key(browser, "t", THEATER);
      const inTheater = (await layout(browser)).tape;

      expect([inDefault, inTheater]).toEqual(["tracks", "bar"]);
    });
  });

  describe("expanded tape", () => {
    test("E opens the expanded tape; + zooms in and 0 fits the whole recording", async ({ browser }) => {
      // The zoom keys do nothing while the tape is collapsed.
      await browser.keyboard.press("=");
      await key(browser, "e", (l) => l.dock && !!l.range);
      const expanded = await layout(browser);

      await key(browser, "=", (l) => !!l.range?.includes(" of "));
      await key(browser, "0", (l) => !l.range?.includes(" of "));

      expect(expanded).toMatchObject({ dock: true, strip: null });
      expect(expanded.range).not.toContain(" of ");
      expect((await layout(browser)).range).toBe(expanded.range);
    });

    test("clicking the expanded tape seeks there", async ({ browser }) => {
      await key(browser, "e", (l) => l.dock);
      const canvas = await browser.locator("[data-slot=dock-canvas]").boundingBox();
      if (!canvas) throw new Error("the expanded tape has no canvas");
      const duration = (await player(browser)).duration;
      // Where the click seeks, not where the video then reports it is (player.ts recordSeeks).
      await browser.evaluate(recordSeeks);

      await clickAt(browser, canvas.x + canvas.width * 0.75, canvas.y + canvas.height - 10);

      await expect.poll(async () => Math.abs(((await seeks(browser)).at(-1) ?? 0) - duration * 0.75) < 0.5).toBe(true);
    });

    test("while playing zoomed in, the playhead runs to the middle of the expanded tape, then the tape moves", async ({ browser }) => {
      await zoomedDock(browser);

      // At full zoom on the 30 s fixture the playhead reaches the middle 1.25 s of video in. At a quarter speed that
      // takes 5 s, so even a loaded machine, whose WebKit draws a few frames a second, shows the playhead on its way.
      const follow = await browser.evaluate(async () => {
        const video = document.querySelector("video")!;
        const scroller = document.querySelector("[data-slot=dock-canvas]")!.parentElement!;
        const head = document.querySelector("[data-slot=dock-canvas] > .bg-record")!;
        const offset = () => {
          const view = scroller.getBoundingClientRect();
          return head.getBoundingClientRect().left - (view.left + view.width / 2);
        };
        video.muted = true;
        video.currentTime = 0;
        await video.play();
        // Slowed once its time moves: WebKit on Linux (GStreamer) given a new speed while paused can stall for good.
        await new Promise<void>((moved) => {
          const tick = () => (video.currentTime > 0 ? moved() : requestAnimationFrame(tick));
          tick();
        });
        video.playbackRate = 0.25;
        // Only frames in which the video's time moved count: a stalled video holds the playhead and the tape still.
        const frames: { off: number; left: number }[] = [];
        let t = -1;
        await new Promise<void>((done) => {
          const tick = () => {
            if (video.currentTime !== t) {
              t = video.currentTime;
              frames.push({ off: offset(), left: scroller.scrollLeft });
            }
            // No budget of its own: until the tape has moved in 10 frames, or the video ends without that.
            if (new Set(frames.map((f) => f.left)).size >= 10 || video.ended) done();
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        const off = offset();
        video.pause();
        const before = frames.filter((f) => f.off < -4);
        return {
          approach: before.length,
          scrolledEarly: before.filter((f) => f.left > 0).length,
          scrolls: new Set(frames.map((f) => f.left)).size,
          off: Math.abs(off),
        };
      });

      expect(follow.approach).toBeGreaterThanOrEqual(10);
      expect(follow.scrolledEarly).toBe(0);
      expect(follow.scrolls).toBeGreaterThanOrEqual(10);
      expect(follow.off).toBeLessThanOrEqual(4);
    });

    test("dragging on the expanded tape while it follows seeks without running away", async ({ browser }) => {
      await zoomedDock(browser);
      const view = await browser.evaluate(async () => {
        const video = document.querySelector("video")!;
        video.muted = true;
        video.currentTime = 10;
        await video.play();
        await new Promise((r) => setTimeout(r, 300));
        const r = document.querySelector("[data-slot=dock-canvas]")!.parentElement!.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width };
      });
      const scrollLeft = () => browser.evaluate(() => document.querySelector("[data-slot=dock-canvas]")!.parentElement!.scrollLeft);

      await browser.mouse.move(view.x + view.w * 0.75, view.y + 40);
      await browser.mouse.down();
      const before = await scrollLeft();
      for (let i = 1; i <= 5; i++) await browser.mouse.move(view.x + view.w * 0.75 + i, view.y + 40);
      const during = await scrollLeft();
      await browser.mouse.up();

      expect(Math.abs(during - before)).toBeLessThan(view.w * 0.1);
    });

    test("scrolling the expanded tape by hand while playing turns Follow off", async ({ browser, screen }) => {
      await zoomedDock(browser);
      await browser.evaluate(async () => {
        const video = document.querySelector("video")!;
        video.muted = true;
        video.currentTime = 10;
        await video.play();
        return null;
      });
      // The zoomed canvas runs far off screen: point at its visible part, under the time ruler.
      const canvas = await browser.locator("[data-slot=dock-canvas]").boundingBox();
      if (!canvas) throw new Error("the expanded tape has no canvas");

      await browser.mouse.move(400, canvas.y + 40);
      await browser.mouse.wheel(0, -100000);
      // The view stays where it was scrolled to while the video plays on.
      // No deadline of its own: a loaded machine can hold the video back for seconds.
      await expect.poll(async () => (await player(browser)).t, { timeout: 0 }).toBeGreaterThan(11);

      await expect(screen.getByRole("button", "Follow playhead")).toHaveAttribute("aria-pressed", "false");
      expect(await browser.evaluate(() => document.querySelector("[data-slot=dock-canvas]")!.parentElement!.scrollLeft)).toBe(0);
    });

    test("a wheel over the expanded tape at Fit leaves Follow on", async ({ browser, screen }) => {
      await key(browser, "e", (l) => l.dock && !!l.range);
      await browser.evaluate(async () => {
        const video = document.querySelector("video")!;
        video.muted = true;
        await video.play();
        return null;
      });
      const canvas = await browser.locator("[data-slot=dock-canvas]").boundingBox();
      if (!canvas) throw new Error("the expanded tape has no canvas");

      await browser.mouse.move(canvas.x + canvas.width / 2, canvas.y + 40);
      await browser.mouse.wheel(0, 300);
      await expect.poll(async () => (await player(browser)).t, { timeout: 0 }).toBeGreaterThan(1);

      await expect(screen.getByRole("button", "Follow playhead")).toHaveAttribute("aria-pressed", "true");
    });

    test("a render while playing never steps the playhead back", async ({ browser, screen }) => {
      await zoomedDock(browser);
      await screen.getByRole("button", "Follow playhead").tap();

      // Scrolling re-renders the tape every frame; each write of the playhead's --x must be at or after the last.
      const steps = await browser.evaluate(async () => {
        const video = document.querySelector("video")!;
        const canvas = document.querySelector<HTMLElement>("[data-slot=dock-canvas]")!;
        const scroller = canvas.parentElement!;
        const xs: number[] = [];
        const seen = new MutationObserver(() => xs.push(parseFloat(canvas.style.getPropertyValue("--x"))));
        video.muted = true;
        video.currentTime = 10;
        scroller.scrollLeft = 0;
        await video.play();
        seen.observe(canvas, { attributes: true, attributeFilter: ["style"] });
        await new Promise<void>((done) => {
          const tick = () => {
            scroller.scrollLeft += 2;
            // No budget of its own: a loaded machine's WebKit draws a few frames a second, so wait for the writes.
            if (xs.length < 20 && !video.ended) requestAnimationFrame(tick);
            else done();
          };
          requestAnimationFrame(tick);
        });
        seen.disconnect();
        video.pause();
        return {
          writes: xs.length,
          back: xs.filter((x, i) => i > 0 && x < xs[i - 1]!).length,
        };
      });

      expect(steps.writes).toBeGreaterThanOrEqual(20);
      expect(steps.back).toBe(0);
    });

    test("E collapses the expanded tape again", async ({ browser, screen }) => {
      await screen.getByRole("radio", "Tape: tracks").tap();
      await expect.poll(async () => (await layout(browser)).tape).toBe("tracks");
      await blur(browser);
      await key(browser, "e", (l) => l.dock);

      await key(browser, "e", (l) => !l.dock);

      expect(await layout(browser)).toMatchObject({ dock: false, strip: "tracks" });
    });
  });

  describe("captions", () => {
    test("the voiceover caption shows on the picture while it is spoken", async ({ browser }) => {
      await seek(browser, 2.5);

      await expect.poll(async () => (await layout(browser)).caption).toBe(true);
    });

    test("C hides the caption", async ({ browser }) => {
      await seek(browser, 2.5);
      await expect.poll(async () => (await layout(browser)).caption).toBe(true);

      await key(browser, "c", (l) => !l.caption);

      expect((await layout(browser)).caption).toBe(false);
    });

    test("C shows a hidden caption again", async ({ browser }) => {
      await seek(browser, 2.5);
      await expect.poll(async () => (await layout(browser)).caption).toBe(true);
      await key(browser, "c", (l) => !l.caption);

      await key(browser, "c", (l) => l.caption);

      expect((await layout(browser)).caption).toBe(true);
    });

    test("E in full screen moves the caption without animating it", async ({ browser }) => {
      await seek(browser, 2.5);
      await expect.poll(async () => (await layout(browser)).caption).toBe(true);
      await key(browser, "f", FULL);

      await browser.keyboard.press("e");
      // The dock must be open in that same frame, so a key that did nothing cannot pass as "no animation".
      const next = await browser.evaluate(
        () =>
          new Promise<{ anims: number; dock: boolean }>((done) =>
            requestAnimationFrame(() =>
              done({
                anims: document.querySelector("[data-slot=caption]")?.getAnimations().length ?? -1,
                dock: (document.querySelector(".v-dock")?.getClientRects().length ?? 0) > 0,
              }),
            ),
          ),
      );

      expect(next).toEqual({ anims: 0, dock: true });
    });
  });

  describe("shortcut sheet", () => {
    test("? opens the shortcut sheet at once, with no animation", async ({ browser, screen }) => {
      await browser.keyboard.press("?");
      const next = await animationsNextFrame(browser, "[role=dialog], [data-slot^=dialog]");

      await expect(screen.getByRole("dialog", "Keyboard")).toBeVisible();
      expect(next).toEqual({ anims: 0, present: true });
    });

    test("Esc closes the shortcut sheet at once, with no animation", async ({ browser, screen }) => {
      await browser.keyboard.press("?");
      await screen.getByRole("dialog", "Keyboard").waitFor();

      await browser.keyboard.press("Escape");
      const next = await animationsNextFrame(browser, "[role=dialog], [data-slot^=dialog]");

      await expect(screen.getByRole("dialog")).toHaveCount(0);
      // Base UI unmounts the popup a frame or two later, once it sees no exit animation to wait for.
      expect(next.anims).toBe(0);
    });
  });

  describe("Failed filter", () => {
    test("the Failed chip shows only failed requests and errors", async ({ browser, screen }) => {
      const chip = screen.getByRole("button", /^Failed \d+$/);
      const failed = Number((await chip.textContent())?.match(/\d+/)?.[0]);
      const rows = browser.locator("[data-event]");
      await expect.poll(() => rows.count()).toBeGreaterThan(failed);

      await chip.tap();

      expect(failed).toBeGreaterThan(0);
      await expect(rows).toHaveCount(failed);
    });

    test("tapping the Failed chip again shows every event", async ({ browser, screen }) => {
      const chip = screen.getByRole("button", /^Failed \d+$/);
      const failed = Number((await chip.textContent())?.match(/\d+/)?.[0]);
      const rows = browser.locator("[data-event]");
      // Every event and voiceover line. Events and transcript load apart, so a count taken once some rows show can
      // miss the transcript's.
      const all = EVENTS.length + TRANSCRIPT.length;
      await rows.nth(all - 1).waitFor();
      await chip.tap();
      await expect(rows).toHaveCount(failed);

      await chip.tap();

      await expect(rows).toHaveCount(all);
    });
  });

  describe("full screen", () => {
    test("F enters full screen", async ({ browser }) => {
      await key(browser, "f", FULL);

      expect(await layout(browser)).toMatchObject({ full: true, mode: "full" });
      expect((await player(browser)).fullscreen).toBe(true);
    });

    test("F leaves full screen", async ({ browser }) => {
      await key(browser, "f", FULL);

      await key(browser, "f", (l) => !l.full && l.mode === "default");

      expect(await layout(browser)).toMatchObject({ full: false, mode: "default" });
    });

    test("Esc leaves full screen", async ({ browser }) => {
      await key(browser, "f", FULL);

      await key(browser, "Escape", (l) => !l.full && l.mode === "default");

      expect(await layout(browser)).toMatchObject({ full: false, mode: "default" });
    });

    test("the controls hide after 2.6 s idle while playing", async ({ browser }) => {
      await key(browser, "f", FULL);

      await browser.keyboard.press("Space");

      await expect.poll(async () => isIdle(await controls(browser)), { timeout: 6_000 }).toBe(true);
      expect((await player(browser)).paused).toBe(false);
    });

    test("moving the mouse brings idle controls back", async ({ browser }) => {
      await key(browser, "f", FULL);
      await browser.keyboard.press("Space");
      await expect.poll(async () => isIdle(await controls(browser)), { timeout: 6_000 }).toBe(true);

      await browser.mouse.move(400, 300);
      await browser.mouse.move(420, 320);

      await expect.poll(async () => controls(browser)).toMatchObject({ idle: false, opacity: "1" });
      expect((await controls(browser)).cursor).not.toBe("none");
    });

    test("a key brings idle controls back at once, with no fade in", async ({ browser }) => {
      await key(browser, "f", FULL);
      await browser.keyboard.press("Space");
      await expect.poll(async () => isIdle(await controls(browser)), { timeout: 6_000 }).toBe(true);

      // The controls' opacity at the moment the viewer leaves idle, where a fade in would still read 0. Read then, not
      // a frame later: a loaded machine can hold the next frame back past the 2.6 s that hide the controls again.
      await browser.evaluate(() => {
        const viewer = document.querySelector<HTMLElement>(".viewer")!;
        new MutationObserver((_, observer) => {
          if ("idle" in viewer.dataset) return;
          (window as unknown as { __wakeOpacity: string }).__wakeOpacity = getComputedStyle(document.querySelector(".v-ctl")!).opacity;
          observer.disconnect();
        }).observe(viewer, { attributes: true, attributeFilter: ["data-idle"] });
        return null;
      });

      await browser.keyboard.press("ArrowRight");

      await expect.poll(() => browser.evaluate(() => (window as unknown as { __wakeOpacity?: string }).__wakeOpacity ?? null)).toBe("1");
    });

    test("with the expanded tape the controls keep the theme background, not the black stage", async ({ browser }) => {
      await key(browser, "f", FULL);

      await key(browser, "e", (l) => l.dock);
      const background = await browser.evaluate(() => getComputedStyle(document.querySelector(".v-ctl")!).backgroundColor);

      expect(await layout(browser)).toMatchObject({ full: true, dock: true });
      expect(background).not.toMatch(/^rgba?\(0, 0, 0(, 1)?\)$/);
      expect(background).not.toBe("rgba(0, 0, 0, 0)");
    });

    test("a long title in the top bar never cuts a fact", async ({ browser, recording, request }) => {
      const title = `Player check: ${"checkout fails after applying the discount code on the storefront, ".repeat(3)}`.slice(0, 200);
      await request.patch(`/api/recordings/${recording}`, { json: { title } });
      await expect.poll(() => browser.title()).toBe(`${title} · Tape`);
      await key(browser, "f", FULL);

      await browser.mouse.move(400, 300);
      await expect.poll(async () => (await controls(browser)).idle).toBe(false);
      const facts = await browser.evaluate(() => {
        const box = document.querySelector(".v-topbar [data-slot=facts]")!.getBoundingClientRect();
        return [...document.querySelectorAll(".v-topbar [data-slot=facts] > span")].map((f) => {
          const r = f.getBoundingClientRect();
          const shown = r.top < box.bottom;
          return { text: f.textContent, shown, cut: shown && (f.scrollWidth > f.clientWidth + 1 || r.right > box.right + 1) };
        });
      });

      expect(facts.some((f) => f.shown)).toBe(true);
      expect(facts.filter((f) => f.cut)).toEqual([]);
    });
  });

  test("the playhead moves every frame during playback", async ({ browser }) => {
    const playhead = await browser.evaluate(async () => {
      const video = document.querySelector("video")!;
      video.muted = true;
      video.currentTime = 0;
      await video.play();
      const head = document.querySelector("[role=slider] .bg-record")!.parentElement!;
      const seen: string[] = [];
      const start = performance.now();
      await new Promise<void>((done) => {
        const tick = () => {
          seen.push(getComputedStyle(head).transform);
          if (performance.now() - start < 1500) requestAnimationFrame(tick);
          else done();
        };
        requestAnimationFrame(tick);
      });
      video.pause();
      return { frames: seen.length, positions: new Set(seen).size };
    });

    expect(playhead.positions).toBeGreaterThanOrEqual(Math.min(20, playhead.frames * 0.5));
  });
});
