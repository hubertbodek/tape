import { hostOf, isApiCall, isFailure } from "./query.ts";
import type { IndexedEvent, NetworkEvent } from "./types.ts";

type Request = IndexedEvent & NetworkEvent;

/** A successful read answers a click or typing when it starts this soon after it. */
const ACTION_WINDOW_MS = 1500;

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** A WebSocket or event stream: one line per connection, however many messages it carries. */
function isStream(e: NetworkEvent): boolean {
  return (
    e.resourceType === "websocket" || e.resourceType === "eventsource" || (e.mimeType ?? "").toLowerCase().includes("text/event-stream")
  );
}

const withoutHash = (url: string) => url.split("#", 1)[0]!;

/** A URL without its query and hash: a filter written to the URL or an anchor stays on the same page. */
function pageOf(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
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
 * in its tab, unless that action opened another page (a navigation to a different path follows it inside
 * the window): the navigation line then stands for the action, and the reads around it are the new page
 * loading. Routers fetch a page's data before they change the URL, so those reads start on both sides.
 */
export function backgroundRequests(events: IndexedEvent[]): Request[] {
  // An embedded frame's document is stored like a page's; only a page has a navigation or tab event with its URL.
  const pages = new Set(events.flatMap((e) => (e.kind === "navigation" || e.kind === "tab" ? [withoutHash(e.url)] : [])));
  const alwaysShown = (e: NetworkEvent) =>
    isFailure(e) ||
    e.status === undefined ||
    !READ_METHODS.has(e.method.toUpperCase()) ||
    isStream(e) ||
    (e.resourceType === "document" && pages.has(withoutHash(e.url)));

  // Tabs are told apart only when every event names its tab; a recording that leaves some out is read as one tab.
  const perTab = events.every((e) => e.tabId !== undefined);
  const background: Request[] = [];
  const tabs = new Map<string, Tab>();
  for (const e of events) {
    const key = perTab ? `${e.sourceId ?? ""}/${e.tabId}` : "";
    const tab = tabs.get(key) ?? { answers: [] };
    tabs.set(key, tab);
    const inWindow = tab.action !== undefined && e.ms - tab.action.ms <= ACTION_WINDOW_MS;
    if (e.kind === "click" || e.kind === "input") {
      tab.action = { ms: e.ms, page: e.pageUrl ? pageOf(e.pageUrl) : tab.page };
      tab.answers = [];
    } else if (e.kind === "tab") {
      tab.page = pageOf(e.url);
    } else if (e.kind === "navigation") {
      tab.page = pageOf(e.url);
      if (tab.action && tab.page !== tab.action.page) {
        if (inWindow) background.push(...tab.answers);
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
