// Reads of the viewer's player and layout that no role or label shows: the <video> element's state and the
// viewer's data attributes. Tests wait on them with expect.poll.
import type { Browser } from "@e2e-dev/web";

export interface PlayerState {
  controls: boolean;
  paused: boolean;
  t: number;
  duration: number;
  muted: boolean;
  volume: number;
  rate: number;
  fullscreen: boolean;
  time: string | null;
  /** The focused element's aria-label, or its tag name. */
  focus: string | null;
}

export const player = (browser: Browser): Promise<PlayerState> =>
  browser.evaluate(() => {
    const v = document.querySelector("video")!;
    const active = document.activeElement;
    return {
      controls: v.controls,
      paused: v.paused,
      t: v.currentTime,
      duration: v.duration,
      muted: v.muted,
      volume: v.volume,
      rate: v.playbackRate,
      fullscreen: !!document.fullscreenElement?.contains(v),
      time: document.querySelector("[data-slot=time]")?.textContent ?? null,
      focus: active?.getAttribute("aria-label") ?? active?.tagName ?? null,
    };
  });

export interface Layout {
  mode: string | null;
  tape: string | null;
  idle: boolean;
  panel: boolean;
  /** The collapsed TapeStrip's variant (bar or tracks), or null when it is not shown. */
  strip: string | null;
  dock: boolean;
  range: string | null;
  caption: boolean;
  full: boolean;
}

export const layout = (browser: Browser): Promise<Layout> =>
  browser.evaluate(() => {
    const root = document.querySelector<HTMLElement>(".viewer")!;
    const shown = (sel: string) => (document.querySelector(sel)?.getClientRects().length ?? 0) > 0;
    return {
      mode: root.dataset.mode ?? null,
      tape: root.dataset.tape ?? null,
      idle: "idle" in root.dataset,
      panel: shown(".v-panel"),
      strip: shown(".v-tape") ? document.querySelector(".v-tape")!.getAttribute("data-variant") : null,
      dock: shown(".v-dock"),
      range: document.querySelector("[data-slot=dock-range]")?.textContent ?? null,
      caption: !!document.querySelector("[data-slot=caption]"),
      full: !!document.fullscreenElement,
    };
  });

/** Waits until the video is on the page and has its metadata (duration), as the controls need it. */
export const videoReady = async (browser: Browser): Promise<boolean> => {
  // The viewer shows a placeholder until the recording's meta arrives, then mounts the <video>.
  await browser.locator("video").waitFor();
  return browser.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const v = document.querySelector("video")!;
        if (v.error) return resolve(false);
        if (v.readyState >= 1) return resolve(true);
        v.addEventListener("loadedmetadata", () => resolve(true), { once: true });
        v.addEventListener("error", () => resolve(false), { once: true });
      }),
  );
};

/**
 * From now on, records where each seek of the video goes, as it starts (the `seeking` event). Read it with `seeks`.
 * WebKit on Linux (GStreamer) rewinds a video seeked to its very end back to 0:00 a moment later, so `currentTime`
 * read after End depends on how soon the read comes; the seek's target does not.
 */
export const watchSeeks = (browser: Browser) =>
  browser.evaluate(() => {
    const w = window as unknown as { __seeks: number[] };
    const v = document.querySelector("video")!;
    w.__seeks = [];
    v.addEventListener("seeking", () => w.__seeks.push(v.currentTime));
    return null;
  });

/** The seek targets since `watchSeeks`, in seconds, oldest first. */
export const seeks = (browser: Browser): Promise<number[]> => browser.evaluate(() => (window as unknown as { __seeks: number[] }).__seeks);

/** Drops focus from whatever has it, so a key reaches the page's own shortcuts. */
export const blur = (browser: Browser) =>
  browser.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    return null;
  });

/** Within 0.3 s, the step the seek checks allow. */
export const near = (a: number, b: number) => Math.abs(a - b) < 0.3;

/** The time readout's form: m:ss. */
export const clockOf = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
