// Reads of the viewer's player and layout that no role or label shows: the <video> element's state and the
// viewer's data attributes. Tests wait on them with expect.poll.
import type { Browser } from "@e2e-dev/web";
import { expect } from "e2e";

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
 * Records where the page seeks the video: every value it sets `currentTime` to, as it sets it. Add it with
 * `browser.addInitScript(recordSeeks)` before `app.open`, or run it with `browser.evaluate(recordSeeks)` on an open
 * page; read it with `seeks` and `seekedTo`.
 *
 * Tests of where a key or click seeks read the target the viewer sets, not `currentTime` afterwards, which the media
 * engine reports: WebKit on Linux (GStreamer) moves a video seeked to its very end back to 0:00, sometimes before the
 * `seeking` event runs, and, rarely, one seeked again while an earlier seek was still running.
 */
export const recordSeeks = () => {
  const w = window as unknown as { __seeks?: number[]; __seekMark?: number };
  const installed = !!w.__seeks;
  w.__seeks = [];
  delete w.__seekMark;
  if (installed) return null;
  const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")!;
  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
    ...time,
    set(this: HTMLMediaElement, t: number) {
      w.__seeks!.push(t);
      time.set!.call(this, t);
    },
  });
  return null;
};

/** The seek targets since `recordSeeks`, in seconds, oldest first. */
export const seeks = (browser: Browser): Promise<number[]> =>
  browser.evaluate(() => (window as unknown as { __seeks?: number[] }).__seeks ?? []);

/**
 * Waits until the page's last seek since the previous `seekedTo` went to `target` (within 0.3 s) and the video has
 * finished it, so the next step never seeks while this one still runs. A seek the page makes after it fails the check;
 * a rewind the engine makes afterwards (`recordSeeks`) changes nothing. Returns every seek target so far.
 */
export async function seekedTo(browser: Browser, target: number): Promise<number[]> {
  // One page call checks and moves the mark, so no seek can land between the check and the mark.
  const settled = () =>
    browser.evaluate(
      ({ target, within }) => {
        const w = window as unknown as { __seeks?: number[]; __seekMark?: number };
        const seeks = w.__seeks ?? [];
        const last = seeks.slice(w.__seekMark ?? 0).at(-1);
        if (last === undefined || !(Math.abs(last - target) < within) || document.querySelector("video")!.seeking) return null;
        w.__seekMark = seeks.length;
        return seeks;
      },
      { target, within: NEAR },
    );
  let all: number[] | null = null;
  // No deadline of its own: a loaded machine's media engine can take seconds to finish a seek.
  await expect.poll(async () => (all = await settled()) !== null, { timeout: 0 }).toBe(true);
  return all!;
}

/** Drops focus from whatever has it, so a key reaches the page's own shortcuts. */
export const blur = (browser: Browser) =>
  browser.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    return null;
  });

/** Within 0.3 s, the step the seek checks allow. */
const NEAR = 0.3;

/** The time readout's form: m:ss. */
export const clockOf = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
