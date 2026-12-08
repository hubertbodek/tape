import { hostOf, isApiCall, isFailure } from "./query.ts";
import type { IndexedEvent, NetworkEvent } from "./types.ts";

type Request = IndexedEvent & NetworkEvent;

/** A successful read answers a click or typing when it starts this soon after it. */
const ACTION_WINDOW_MS = 1500;

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** A WebSocket or event stream: one line per connection, however many messages it carries. */
function isStream(e: NetworkEvent): boolean {
  return e.resourceType === "websocket" || e.resourceType === "eventsource" || (e.mimeType ?? "").includes("text/event-stream");
}

const withoutHash = (url: string) => url.split("#", 1)[0]!;

/**
 * The successful reads that no click or typing asked for: polling, prefetching, embedded frames and what
 * a page fetches while it loads. The timeline counts them in one line (`backgroundSummary`) instead of
 * listing them; get_network and get_events still return every one.
 *
 * Never in this list: failures, pending requests, mutations, streams, and the document of a page the
 * recording navigated to. A read also stays out when it starts within ACTION_WINDOW_MS after a click or
 * typing, unless that action opened a page (a navigation follows it inside the window): the navigation
 * line then stands for the action, and the reads around it are the new page loading.
 */
export function backgroundRequests(events: IndexedEvent[]): Request[] {
  // An embedded frame's document is stored like a page's; only a page has a navigation to its URL.
  const pages = new Set(events.flatMap((e) => (e.kind === "navigation" ? [withoutHash(e.url)] : [])));
  const alwaysShown = (e: NetworkEvent) =>
    isFailure(e) ||
    e.status === undefined ||
    !READ_METHODS.has(e.method.toUpperCase()) ||
    isStream(e) ||
    (e.resourceType === "document" && pages.has(withoutHash(e.url)));

  const background: Request[] = [];
  let actionMs: number | undefined;
  let answers: Request[] = [];
  for (const e of events) {
    if (e.kind === "click" || e.kind === "input") {
      actionMs = e.ms;
      answers = [];
    } else if (e.kind === "navigation") {
      if (actionMs !== undefined && e.ms - actionMs <= ACTION_WINDOW_MS) background.push(...answers);
      actionMs = undefined;
      answers = [];
    } else if (e.kind === "network" && isApiCall(e) && !alwaysShown(e)) {
      if (actionMs !== undefined && e.ms - actionMs <= ACTION_WINDOW_MS) answers.push(e);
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
