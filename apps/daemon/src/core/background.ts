import { hostOf, isApiCall, isFailure } from "./query.ts";
import type { IndexedEvent, NetworkEvent } from "./types.ts";

type Request = IndexedEvent & NetworkEvent;

/** A successful read answers a click or typing when it starts this soon after it. */
const ACTION_WINDOW_MS = 1500;

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** A WebSocket or event stream: one line per connection, however many messages it carries. */
function isStream(e: NetworkEvent): boolean {
  return (
    e.stream !== undefined ||
    e.resourceType === "websocket" ||
    e.resourceType === "eventsource" ||
    (e.mimeType ?? "").toLowerCase().includes("text/event-stream")
  );
}

/** A URL without its query and hash: a filter written to the URL or an anchor stays on the same page. */
function pageOf(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

/** Whether a read fetches `page` itself, something under its path, or a Next.js RSC route prefetch. */
function loads(url: string, page: string): boolean {
  const read = pageOf(url);
  if (read === page) return true;
  if (/[?&]_rsc=/.test(url)) return true;
  const under = page.endsWith("/") ? page : page + "/";
  // The root is a prefix of every path on its origin, so it claims only itself.
  return URL.parse(under)?.pathname !== "/" && read.startsWith(under);
}

/** One browser tab's place in the rule: the page it shows, and the click or typing still waiting for its reads. */
interface Tab {
  page?: string;
  action?: { ms: number; page?: string };
  answers: Request[];
}

/**
 * The successful reads that no click or typing asked for: polling, prefetching, embedded frames and what
 * a page fetches while it loads. The timeline counts them in one line (`backgroundSummary`) instead of
 * listing them; get_network and get_events still return every one.
 *
 * Never in this list: failures, pending requests, mutations, streams, and the document of a page the
 * recording shows. A read also stays out when it starts within ACTION_WINDOW_MS after a click or typing
 * in its tab. One exception: when that action opens another page (a navigation to a different path
 * follows it inside the window), the navigation line stands for the page's loading. Routers fetch a
 * page's data before they change the URL, so the reads to that page's path fold on both sides of the
 * navigation; a read to anywhere else before it (a validation call) is still the action's answer. After
 * the navigation, every read in the window folds as part of the page's loading.
 */
export function backgroundRequests(events: IndexedEvent[]): Request[] {
  // An embedded frame's document is stored like a page's; only a page has a navigation or tab event with its URL.
  const pages = new Set(events.flatMap((e) => (e.kind === "navigation" || e.kind === "tab" ? [pageOf(e.url)] : [])));
  const alwaysShown = (e: NetworkEvent) =>
    isFailure(e) ||
    e.status === undefined ||
    !READ_METHODS.has(e.method.toUpperCase()) ||
    isStream(e) ||
    (e.resourceType === "document" && pages.has(pageOf(e.url)));

  // Tabs are told apart only when every event the rule reads names its tab; otherwise the recording is read as one tab.
  const unread = (e: IndexedEvent) => e.kind === "console" || (e.kind === "network" && !isApiCall(e));
  const perTab = events.every((e) => unread(e) || e.tabId !== undefined);
  const background: Request[] = [];
  const tabs = new Map<string, Tab>();
  for (const e of events) {
    const key = perTab ? `${e.sourceId ?? ""}/${e.tabId}` : "";
    const tab = tabs.get(key) ?? { answers: [] };
    tabs.set(key, tab);
    const inWindow = tab.action !== undefined && e.ms - tab.action.ms <= ACTION_WINDOW_MS;
    if (e.kind === "click" || e.kind === "input") {
      // The tab's own page first: a click inside an embedded frame reports the frame's URL.
      tab.action = { ms: e.ms, page: tab.page ?? (e.pageUrl ? pageOf(e.pageUrl) : undefined) };
      tab.answers = [];
    } else if (e.kind === "tab") {
      // A tab the extension may not read (a new tab, a browser page) comes with an empty URL: the page is unknown.
      tab.page = e.url ? pageOf(e.url) : undefined;
    } else if (e.kind === "navigation") {
      const page = pageOf(e.url);
      tab.page = page;
      // A full reload resets the page even when the path stays the same: reads after it are page load, not an earlier click's answer.
      if (e.transition === "reload") {
        tab.action = undefined;
        tab.answers = [];
      } else if (tab.action?.page !== undefined && page !== tab.action.page) {
        // Without a known page to compare with, the navigation claims nothing and the reads stay listed.
        if (inWindow) background.push(...tab.answers.filter((read) => loads(read.url, page)));
        tab.action = undefined;
        tab.answers = [];
      }
    } else if (e.kind === "network" && isApiCall(e) && !alwaysShown(e)) {
      if (inWindow) tab.answers.push(e);
      else background.push(e);
    }
  }
  return background;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "+ 96 successful GET requests to 7 hosts (get_network to list them)" */
export function backgroundSummary(background: NetworkEvent[]): string {
  const methods = [...new Set(background.map((e) => e.method.toUpperCase()))].join("/");
  const hosts = new Set(background.map((e) => hostOf(e.url)));
  return `+ ${plural(background.length, `successful ${methods} request`)} to ${plural(hosts.size, "host")} (get_network to list them)`;
}
