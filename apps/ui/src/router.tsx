// A handful of routes do not need a router library: / (library), /r/<id> (recording), /setup, /doctor and /settings.
import { parseTimeAnchor } from "@tape/daemon/refs";
import { useMemo, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

export type Route =
  | { name: "library"; connect?: boolean; titles?: boolean }
  | { name: "recording"; id: string; atMs?: number; toMs?: number; eventIndex?: number }
  | { name: "setup"; doctor: boolean }
  | { name: "settings" }
  | { name: "notFound" };

function parseNonNegInt(raw: string | null): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function parse(pathname: string, search = "", hash = ""): Route {
  if (pathname === "/" || pathname === "/index.html") return { name: "library" };
  if (pathname === "/connect") return { name: "library", connect: true };
  if (pathname === "/titles") return { name: "library", titles: true };
  if (pathname === "/settings") return { name: "settings" };
  if (pathname === "/setup" || pathname === "/doctor") return { name: "setup", doctor: pathname === "/doctor" };
  const m = pathname.match(/^\/r\/([a-z0-9]+)\/?$/);
  if (!m) return { name: "notFound" };
  const params = new URLSearchParams(search);
  let atMs: number | undefined;
  let toMs: number | undefined;
  const atRaw = params.get("at");
  if (atRaw) {
    const ms = parseNonNegInt(atRaw);
    if (ms !== undefined) atMs = ms;
    else {
      try {
        const parsed = parseTimeAnchor(atRaw);
        if (parsed) {
          atMs = parsed.atMs;
          toMs = parsed.toMs;
        }
      } catch {}
    }
  }
  const toRaw = parseNonNegInt(params.get("to"));
  if (toRaw !== undefined && atMs !== undefined && toRaw >= atMs) toMs = toRaw;
  let eventIndex = parseNonNegInt(params.get("event"));
  if (eventIndex === undefined && hash.startsWith("#")) {
    eventIndex = parseNonNegInt(hash.slice(1));
  }
  return {
    name: "recording",
    id: m[1]!,
    ...(atMs !== undefined && { atMs }),
    ...(toMs !== undefined && { toMs }),
    ...(eventIndex !== undefined && { eventIndex }),
  };
}

const NAV_EVENT = "tape:navigate";

/** On the dev server, keeps the `?data=` fixture choice (src/dev) across in-app navigation. */
function keepDevQuery(to: string): string {
  if (!import.meta.env.DEV || /[?&]data=/.test(to)) return to;
  const data = new URLSearchParams(location.search).get("data");
  return data ? `${to}${to.includes("?") ? "&" : "?"}data=${encodeURIComponent(data)}` : to;
}

// Scroll positions per history entry, so Back returns to where the page was. The browser's own restoration
// scrolls before the page has rendered and loaded its list, so it is off. Each entry carries a key in its state,
// stamped when the page leaves it: stamping on load would be a navigation of its own (replaceState).
type EntryState = { key?: string } | null;
const scrollByEntry = new Map<string, number>();
const newKey = () => Math.random().toString(36).slice(2, 10);
const stateKey = () => (history.state as EntryState)?.key ?? null;
history.scrollRestoration = "manual";
let currentEntry = stateKey();
function keepScroll() {
  if (!currentEntry) {
    currentEntry = newKey();
    history.replaceState({ ...(history.state as EntryState), key: currentEntry }, "");
  }
  scrollByEntry.set(currentEntry, window.scrollY);
}
/** Navigations so far (navigate, Back, Forward): not replaceParam, which only records what is on screen. */
let navigations = 0;
const STOP_ON = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
let stopRestoring = () => {};

/** Scrolls to y once the page is tall enough (its list may still be loading); gives up after 3 s or on user input. */
function restoreScroll(y: number) {
  stopRestoring();
  const until = performance.now() + 3000;
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const type of STOP_ON) window.removeEventListener(type, stop);
  };
  stopRestoring = stop;
  for (const type of STOP_ON) window.addEventListener(type, stop, { passive: true });
  const step = () => {
    window.scrollTo(0, y);
    if (Math.abs(window.scrollY - y) < 1 || performance.now() > until) return stop();
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
}

// Registered before any useRoute listener, so the page leaving is still on screen when its position is kept.
// An entry left without a key (only one never left through navigate) keeps no position.
window.addEventListener("popstate", () => {
  navigations++;
  if (currentEntry) scrollByEntry.set(currentEntry, window.scrollY);
  currentEntry = stateKey();
  restoreScroll((currentEntry && scrollByEntry.get(currentEntry)) || 0);
});

export function navigate(to: string) {
  to = keepDevQuery(to);
  if (to === location.pathname + location.search) return;
  navigations++;
  keepScroll();
  currentEntry = newKey();
  stopRestoring();
  history.pushState({ key: currentEntry }, "", to);
  window.dispatchEvent(new Event(NAV_EVENT));
  window.scrollTo(0, 0);
}

/**
 * Sets one query parameter of the page on screen, in place: no navigation, no new history entry. The Library keeps its
 * search there, so Back from a recording returns to it. Best effort: WebKit (the Tape window) refuses history calls
 * past 100 in 30 s, and a URL that falls behind is better than an error in a keystroke's handler.
 */
export function replaceParam(name: string, value: string) {
  const url = new URL(location.href);
  if (value) url.searchParams.set(name, value);
  else url.searchParams.delete(name);
  const to = url.pathname + url.search + url.hash;
  if (to === location.pathname + location.search + location.hash) return;
  try {
    history.replaceState(history.state, "", to);
  } catch {}
}

/** One query parameter of the page on screen ("" when absent). */
export const searchParam = (name: string): string => new URLSearchParams(location.search).get(name) ?? "";

function subscribe(onChange: () => void) {
  window.addEventListener("popstate", onChange);
  window.addEventListener("hashchange", onChange);
  window.addEventListener(NAV_EVENT, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener(NAV_EVENT, onChange);
  };
}

export function useRoute(): Route {
  const key = useSyncExternalStore(subscribe, () => `${location.pathname}\0${location.search}\0${location.hash}`);
  return useMemo(() => {
    const [pathname = "/", search = "", hash = ""] = key.split("\0");
    return parse(pathname, search, hash);
  }, [key]);
}

/** Counts navigations, so a page can tell its own state from what a navigation brought (see `navigations`). */
export function useNavigations(): number {
  return useSyncExternalStore(subscribe, () => navigations);
}

/** An <a> that navigates in place; modified clicks (⌘, middle button) keep their browser meaning. */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  function handle(e: MouseEvent<HTMLAnchorElement>) {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  }
  return <a href={keepDevQuery(href)} onClick={handle} {...rest} />;
}
