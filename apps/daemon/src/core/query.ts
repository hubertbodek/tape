import { clock, oneLine, quote, truncate } from "./format.ts";
import { describeStream } from "./stream.ts";
import type { ClickComponent, EventKind, IndexedEvent, NetworkEvent, SourceLocation, StreamMessage } from "./types.ts";

export interface EventFilter {
  types?: Array<"network" | "console" | "user">;
  index?: number[];
  fromMs?: number;
  toMs?: number;
  statusCode?: string[]; // "500", "4xx", "failed"
  method?: string[];
  host?: string[];
  contentType?: string[];
  logLevel?: string[];
  /** Include page assets (scripts, images, styles) that are not failures. Default false. */
  assets?: boolean;
}

const USER_KINDS: EventKind[] = ["click", "input", "navigation", "tab"];

/** API calls: what a page asked its backend for. Everything else the browser fetched is an asset. */
export function isApiCall(e: NetworkEvent): boolean {
  return (
    e.resourceType === "fetch" ||
    e.resourceType === "xhr" ||
    e.resourceType === "document" ||
    e.resourceType === "websocket" ||
    e.resourceType === "eventsource"
  );
}

export function isFailure(e: NetworkEvent): boolean {
  return e.error !== undefined || (e.status !== undefined && (e.status >= 400 || e.status === 0));
}

function statusMatches(e: NetworkEvent, patterns: string[]): boolean {
  return patterns.some((p) => {
    const pat = p.trim().toLowerCase();
    if (pat === "failed" || pat === "error") return isFailure(e);
    if (e.status === undefined) return false;
    const s = String(e.status);
    if (/^[1-5]xx$/.test(pat)) return s[0] === pat[0];
    return s === pat;
  });
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The ms of a stream message on the recording clock of its connection's event. */
export const messageMs = (e: IndexedEvent, m: StreamMessage) => Math.max(0, e.ms + (m.t - e.t));

/** An event is in a time window when it starts there; a connection also when one of its messages arrived there. */
function inWindow(e: IndexedEvent, fromMs = -Infinity, toMs = Infinity): boolean {
  if (e.ms >= fromMs && e.ms <= toMs) return true;
  if (e.kind !== "network" || !e.stream) return false;
  return e.stream.messages.some((m) => {
    const ms = messageMs(e, m);
    return ms >= fromMs && ms <= toMs;
  });
}

export function filterEvents(events: IndexedEvent[], f: EventFilter): IndexedEvent[] {
  const wantIndex = f.index ? new Set(f.index) : null;
  const networkFilter = !!(f.statusCode?.length || f.method?.length || f.host?.length || f.contentType?.length);
  const consoleFilter = !!f.logLevel?.length;
  let types = f.types?.length ? new Set(f.types) : null;
  if (!types && (networkFilter || consoleFilter)) {
    types = new Set();
    if (networkFilter) types.add("network");
    if (consoleFilter) types.add("console");
  }

  return events.filter((e) => {
    if (wantIndex && !wantIndex.has(e.index)) return false;
    if ((f.fromMs !== undefined || f.toMs !== undefined) && !inWindow(e, f.fromMs, f.toMs)) return false;
    if (types) {
      const group = e.kind === "network" ? "network" : e.kind === "console" ? "console" : "user";
      if (!types.has(group)) return false;
    }
    if (e.kind === "network") {
      // Explicit index lookup still inspects page assets (scripts, images, styles) even when `assets` is false.
      if (!wantIndex && !f.assets && !isApiCall(e) && !isFailure(e)) return false;
      if (f.statusCode?.length && !statusMatches(e, f.statusCode)) return false;
      if (f.method?.length && !f.method.some((m) => m.toUpperCase() === e.method.toUpperCase())) return false;
      if (f.host?.length && !f.host.some((h) => hostOf(e.url).includes(h) || e.url.includes(h))) return false;
      if (f.contentType?.length && !f.contentType.some((c) => (e.mimeType ?? "").includes(c))) return false;
    }
    if (e.kind === "console" && f.logLevel?.length && !f.logLevel.includes(e.level)) return false;
    return true;
  });
}

export function isUserEvent(e: IndexedEvent): boolean {
  return USER_KINDS.includes(e.kind);
}

export interface RenderOptions {
  bodies?: "errors" | "all" | "none";
  headers?: boolean;
  bodyLimit?: number;
  /** List the stream messages in this window (ms on the recording clock), whatever `bodies` says short of "none". */
  fromMs?: number;
  toMs?: number;
}

/** "src/views/Billing.tsx:142:9" */
export function sourceLabel(s: SourceLocation): string {
  return `${s.file}${s.line ? `:${s.line}${s.column ? `:${s.column}` : ""}` : ""}`;
}

/** "<BillingCard > SaveButton> src/views/Billing.tsx:142:9": the components above a click and where its JSX is. */
export function componentLabel(c: ClickComponent): string {
  const names = c.stack?.length ? c.stack : c.name ? [c.name] : [];
  return [names.length ? `<${names.join(" > ")}>` : "", c.source ? sourceLabel(c.source) : ""].filter(Boolean).join(" ");
}
/** Stream messages listed under one event in text output; `format: "json"` returns all of them. */
const MESSAGE_LINES = 200;
const MESSAGE_CHARS = 1000;
const ARROW = { in: "↓", out: "↑", info: "·" } as const;

/** The one-line summary used in timelines and listings. */
export function summarize(e: IndexedEvent): string {
  switch (e.kind) {
    case "network": {
      const status = e.error
        ? `failed: ${e.error}`
        : e.status !== undefined
          ? `${e.status}${e.statusText ? " " + e.statusText : ""}`
          : "pending";
      const extra = [
        e.resourceType,
        e.durationMs !== undefined ? `${Math.round(e.durationMs)} ms` : undefined,
        e.stream ? describeStream(e.stream) : undefined,
      ]
        .filter(Boolean)
        .join(", ");
      return `${e.method} ${e.url} → ${status} (${extra})`;
    }
    case "console":
      return `console.${e.level}${e.origin === "exception" ? " (uncaught)" : ""}: ${oneLine(e.message, 400)}`;
    case "navigation":
      return `Navigated to ${e.url}${e.transition ? ` (${e.transition})` : ""}`;
    case "tab":
      return `${e.initial ? "On tab" : "Switched to tab"}${e.title ? ` ${quote(oneLine(e.title, 120))}` : ""} (${e.url})`;
    case "click":
      return `Clicked ${e.tag ? `<${e.tag}>` : "element"}${e.text ? ` ${quote(oneLine(e.text, 80))}` : ""} (${e.selector})${e.x !== undefined ? ` at ${e.x},${e.y}` : ""}${e.component ? ` · ${componentLabel(e.component)}` : ""}`;
    case "input":
      return `Typed ${quote(oneLine(e.value, 120))} into ${e.tag ? `<${e.tag}> ` : ""}(${e.selector})`;
  }
}

function headerBlock(h: Record<string, string> | undefined): string {
  if (!h || Object.keys(h).length === 0) return "(none)";
  return Object.entries(h)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n      ");
}

/** One event with the details under it, indented. */
export function renderEvent(e: IndexedEvent, opts: RenderOptions = {}): string {
  const lines = [`[${clock(e.ms)} #${e.index}] ${summarize(e)}`];
  const limit = opts.bodyLimit ?? 4096;
  if (e.kind === "network") {
    const bodies = opts.bodies ?? "errors";
    const showBody = bodies === "all" || (bodies === "errors" && isFailure(e));
    if (e.pageUrl) lines.push(`    page: ${e.pageUrl}`);
    if (opts.headers) {
      lines.push(`    request headers:\n      ${headerBlock(e.requestHeaders)}`);
      lines.push(`    response headers:\n      ${headerBlock(e.responseHeaders)}`);
    }
    if (showBody && e.requestBody) lines.push(`    request body: ${truncate(e.requestBody, limit)}`);
    if (showBody && e.responseBody !== undefined) {
      lines.push(
        `    response body${e.mimeType ? ` (${e.mimeType})` : ""}: ${truncate(e.responseBody, limit)}${e.responseBodyTruncated ? " [truncated at capture]" : ""}`,
      );
    }
    // A time window asks for what happened in it, so a connection's messages there come along.
    const windowed = opts.fromMs !== undefined || opts.toMs !== undefined;
    if (e.stream && (showBody || (bodies !== "none" && windowed))) lines.push(...renderMessages(e, opts));
  } else if (e.kind === "console") {
    if (e.stack) lines.push(`    ${e.stack.split("\n").slice(0, 12).join("\n    ")}`);
    if (e.pageUrl) lines.push(`    page: ${e.pageUrl}`);
  } else if (e.kind === "click" && e.component) {
    const names = e.component.stack?.length ? e.component.stack : e.component.name ? [e.component.name] : [];
    if (names.length) lines.push(`    component: ${names.join(" > ")}`);
    if (e.component.source) lines.push(`    source: ${sourceLabel(e.component.source)}`);
    if (e.pageUrl) lines.push(`    page: ${e.pageUrl}`);
  } else if (e.pageUrl && e.kind !== "navigation" && e.kind !== "tab") {
    lines.push(`    page: ${e.pageUrl}`);
  }
  return lines.join("\n");
}

function renderMessages(e: IndexedEvent & NetworkEvent, opts: RenderOptions): string[] {
  const log = e.stream!;
  const from = opts.fromMs ?? -Infinity;
  const to = opts.toMs ?? Infinity;
  const inRange = log.messages.filter((m) => {
    const ms = messageMs(e, m);
    return ms >= from && ms <= to;
  });
  const windowed = inRange.length !== log.messages.length;
  const head = `    messages (${windowed ? `${inRange.length} of ${log.messages.length} kept, in this window` : `${log.messages.length} kept`}${log.dropped ? `; ${log.dropped} more over the capture limit` : ""}):`;
  const out = [head];
  for (const m of inRange.slice(0, MESSAGE_LINES)) {
    const label = [m.event && m.event !== "message" ? m.event : undefined, m.id ? `id=${m.id}` : undefined].filter(Boolean).join(" ");
    const size = m.truncated || m.binary ? ` [${m.size ?? "?"} B${m.truncated ? ", truncated at capture" : ""}]` : "";
    out.push(
      `      [${clock(messageMs(e, m), true)}] ${ARROW[m.dir]} ${[label, oneLine(m.data, MESSAGE_CHARS)].filter(Boolean).join(": ")}${size}`,
    );
  }
  if (inRange.length > MESSAGE_LINES) {
    out.push(`      … ${inRange.length - MESSAGE_LINES} more; narrow with fromMs/toMs or use format "json"`);
  }
  return out;
}

export interface Page<T> {
  items: T[];
  total: number;
  next?: number;
}

/** Cursor = number of matched items already returned. */
export function paginate<T>(items: T[], limit = 200, after?: number): Page<T> {
  const start = after ?? 0;
  const slice = items.slice(start, start + limit);
  const next = start + slice.length < items.length ? start + slice.length : undefined;
  return { items: slice, total: items.length, next };
}
