// A handful of routes do not need a router library: / (library), /r/<id> (recording), /setup and /doctor.
import { useEffect, useState, type AnchorHTMLAttributes, type MouseEvent } from "react";

export type Route =
  | { name: "library"; connect?: boolean }
  | { name: "recording"; id: string }
  | { name: "setup"; doctor: boolean }
  | { name: "notFound" };

export function parse(pathname: string): Route {
  if (pathname === "/" || pathname === "/index.html") return { name: "library" };
  if (pathname === "/connect") return { name: "library", connect: true };
  if (pathname === "/setup" || pathname === "/doctor") return { name: "setup", doctor: pathname === "/doctor" };
  const m = pathname.match(/^\/r\/([a-z0-9]+)\/?$/);
  return m ? { name: "recording", id: m[1]! } : { name: "notFound" };
}

const NAV_EVENT = "tape:navigate";

/** On the dev server, keeps the `?data=` fixture choice (src/dev) across in-app navigation. */
function keepDevQuery(to: string): string {
  if (!import.meta.env.DEV || to.includes("?")) return to;
  const data = new URLSearchParams(location.search).get("data");
  return data ? `${to}?data=${encodeURIComponent(data)}` : to;
}

// Scroll positions per history entry, so Back returns to where the page was. The browser's own restoration
// scrolls before the page has rendered and loaded its list, so it is off. Each entry carries a key in its state.
type EntryState = { key: string } | null;
const scrollByEntry = new Map<string, number>();
const newKey = () => Math.random().toString(36).slice(2, 10);
function entryKey(): string {
  const key = (history.state as EntryState)?.key;
  if (key) return key;
  const fresh = newKey();
  history.replaceState({ key: fresh }, "");
  return fresh;
}
history.scrollRestoration = "manual";
let currentEntry = entryKey();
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
window.addEventListener("popstate", () => {
  scrollByEntry.set(currentEntry, window.scrollY);
  currentEntry = entryKey();
  restoreScroll(scrollByEntry.get(currentEntry) ?? 0);
});

export function navigate(to: string) {
  to = keepDevQuery(to);
  if (to === location.pathname + location.search) return;
  scrollByEntry.set(currentEntry, window.scrollY);
  currentEntry = newKey();
  stopRestoring();
  history.pushState({ key: currentEntry }, "", to);
  window.dispatchEvent(new Event(NAV_EVENT));
  window.scrollTo(0, 0);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.pathname));
  useEffect(() => {
    const sync = () => setRoute(parse(location.pathname));
    window.addEventListener("popstate", sync);
    window.addEventListener(NAV_EVENT, sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener(NAV_EVENT, sync);
    };
  }, []);
  return route;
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
