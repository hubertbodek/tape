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

export function navigate(to: string) {
  if (to === location.pathname) return;
  history.pushState(null, "", to);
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
  return <a href={href} onClick={handle} {...rest} />;
}
