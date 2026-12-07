// Page-side stand-ins and counters for the viewer, library and window tests. Each is an init script: add it with
// browser.addInitScript before app.open.
import type { Browser } from "@e2e-dev/web";
import { expect } from "e2e";

/**
 * Counts the EventSource connections the page opens to /api/stream. Each holds one of the six connections a
 * browser allows per host, across all its tabs, so a page opens one stream, not one per component.
 */
export function countStreams() {
  const w = window as unknown as { __streams: number; __streamsOpen: number; EventSource: typeof EventSource };
  w.__streams = 0;
  w.__streamsOpen = 0;
  const Native = w.EventSource;
  w.EventSource = class extends Native {
    constructor(url: string | URL, init?: EventSourceInit) {
      super(url, init);
      if (new URL(String(url), location.href).pathname !== "/api/stream") return;
      w.__streams++;
      this.addEventListener("open", () => w.__streamsOpen++, { once: true });
    }
  };
}

export const streams = (browser: Browser): Promise<number> =>
  browser.evaluate(() => (window as unknown as { __streams: number }).__streams);

/**
 * Waits until the page's stream has connected (needs countStreams). A rendered page only proves the first fetch
 * answered: a PATCH sent before the stream connects reaches no one, and the page keeps the old title.
 */
export const live = (browser: Browser) =>
  expect.poll(() => browser.evaluate(() => (window as unknown as { __streamsOpen?: number }).__streamsOpen ?? 0)).toBeGreaterThan(0);

/**
 * A stand-in for the Tape window's Swift bridge that does what MainWindow.swift does: answers the "history" query
 * and, on every change of canGoBack / canGoForward (KVO there, the Navigation API here), dispatches `tape:history`.
 */
export function windowBridge() {
  const w = window as unknown as Record<string, unknown>;
  const n = w.navigation as EventTarget & { canGoBack: boolean; canGoForward: boolean };
  const state = () => ({ canGoBack: n.canGoBack, canGoForward: n.canGoForward });
  w.tapeNative = Object.freeze({ version: "e2e" });
  w.webkit = {
    messageHandlers: {
      tape: { postMessage: () => {} },
      tapeQuery: {
        postMessage: async (q: { type: string }) =>
          q.type === "history" ? state() : q.type === "permissions" ? { microphone: "granted", screen: "granted" } : null,
      },
    },
  };
  n.addEventListener("currententrychange", () => window.dispatchEvent(new CustomEvent("tape:history", { detail: state() })));
}

/** The recording's stored meta, as the daemon serves it. */
export async function stored(request: { get(url: string): Promise<{ json(): Promise<unknown> }> }, id: string) {
  return (await (await request.get(`/api/recordings/${id}`)).json()) as { title?: string; link: string };
}
