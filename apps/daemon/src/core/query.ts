import { clock, ellipsize, oneLine, quote, truncate } from "./format.ts";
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

export interface SummarizeOptions {
  /** Dominant http(s) origin stated once in the header; same-origin URLs render as relative paths. */
  origin?: string;
  /** Compact mode for timelines and listings: omits layout-only selector chains and pixel coordinates. */
  compact?: boolean;
  /** Max URL characters after stripping `origin`. */
  maxUrl?: number;
}

export interface RenderOptions extends SummarizeOptions {
  bodies?: "errors" | "all" | "none";
  headers?: boolean;
  bodyLimit?: number;
  /** List the stream messages in this window (ms on the recording clock), whatever `bodies` says short of "none". */
  fromMs?: number;
  toMs?: number;
  /** Previous event's pageUrl in a list; `page:` is omitted when unchanged. */
  prevPageUrl?: string;
}

const STANDARD_STATUS_TEXT: Record<number, string> = {
  100: "continue",
  101: "switching protocols",
  200: "ok",
  201: "created",
  202: "accepted",
  204: "no content",
  206: "partial content",
  301: "moved permanently",
  302: "found",
  304: "not modified",
  307: "temporary redirect",
  308: "permanent redirect",
  400: "bad request",
  401: "unauthorized",
  403: "forbidden",
  404: "not found",
  405: "method not allowed",
  408: "request timeout",
  409: "conflict",
  410: "gone",
  413: "payload too large",
  422: "unprocessable entity",
  429: "too many requests",
  500: "internal server error",
  502: "bad gateway",
  503: "service unavailable",
  504: "gateway timeout",
};

const SEMANTIC_SELECTOR_RE = /#[A-Za-z0-9_-]+|\[(?:data-testid|data-test|name|aria-label|role|type|placeholder)=[^\]]+\]/;

function httpOrigin(url: string | undefined): string | undefined {
  if (!url || !/^https?:\/\//i.test(url)) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The dominant http(s) origin appearing at least twice across these events, so output can state it once. */
export function primaryOrigin(events: readonly IndexedEvent[]): string | undefined {
  const counts = new Map<string, number>();
  const bump = (url: string | undefined) => {
    const o = httpOrigin(url);
    if (o) counts.set(o, (counts.get(o) ?? 0) + 1);
  };
  for (const e of events) {
    if (e.kind === "network" || e.kind === "navigation" || e.kind === "tab") bump(e.url);
    else if (e.pageUrl) bump(e.pageUrl);
  }
  let best: string | undefined;
  let max = 1;
  for (const [origin, count] of counts) {
    if (count > max) {
      max = count;
      best = origin;
    }
  }
  return best;
}

/** Strips `origin` when it matches (leaving a relative path) and optionally ellipsizes very long URLs. */
export function formatUrl(url: string, opts: Pick<SummarizeOptions, "origin" | "maxUrl"> = {}): string {
  let out = url;
  if (opts.origin) {
    if (out === opts.origin) out = "/";
    else if (out.startsWith(`${opts.origin}/`)) out = out.slice(opts.origin.length);
  }
  return opts.maxUrl ? ellipsize(out, opts.maxUrl) : out;
}

/**
 * Turns a multi-level CSS selector chain into a compact leaf identifier for timelines.
 * Keeps semantic hooks (#id, [data-testid], [name], [aria-label]); drops utility-class chains when the
 * element already has visible text or a React component.
 */
export function compactSelector(selector: string, opts: { hasLabel?: boolean; tag?: string } = {}): string | undefined {
  const trimmed = selector.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(/\s*>\s*/);
  const leaf = parts[parts.length - 1]!.replace(/:nth-(?:of-type|child)\(\d+\)/g, "").trim();
  if (!leaf) return undefined;
  if (SEMANTIC_SELECTOR_RE.test(leaf)) return ellipsize(leaf, 60);
  if (opts.hasLabel) return undefined;
  if (opts.tag && leaf.toLowerCase() === opts.tag.toLowerCase()) return undefined;
  return ellipsize(leaf, 48);
}

function formatStatus(e: NetworkEvent): string {
  if (e.error) return `failed: ${e.error}`;
  if (e.status === undefined) return "pending";
  const raw = e.statusText?.trim();
  if (!raw || /^HTTP\//i.test(raw) || STANDARD_STATUS_TEXT[e.status] === raw.toLowerCase()) return String(e.status);
  return `${e.status} ${raw}`;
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
export function summarize(e: IndexedEvent, opts: SummarizeOptions = {}): string {
  const compact = opts.compact ?? false;
  switch (e.kind) {
    case "network": {
      const status = formatStatus(e);
      const extra = [
        e.resourceType,
        e.durationMs !== undefined ? `${Math.round(e.durationMs)} ms` : undefined,
        e.stream ? describeStream(e.stream) : undefined,
      ]
        .filter(Boolean)
        .join(", ");
      const url = formatUrl(e.url, { origin: opts.origin, maxUrl: opts.maxUrl });
      return `${e.method} ${url} → ${status} (${extra})`;
    }
    case "console":
      return `console.${e.level}${e.origin === "exception" ? " (uncaught)" : ""}: ${oneLine(e.message, compact ? 240 : 400)}`;
    case "navigation":
      return `Navigated to ${formatUrl(e.url, { origin: opts.origin, maxUrl: opts.maxUrl })}${e.transition ? ` (${e.transition})` : ""}`;
    case "tab": {
      const url = formatUrl(e.url, { origin: opts.origin, maxUrl: opts.maxUrl });
      return `${e.initial ? "On tab" : "Switched to tab"}${e.title ? ` ${quote(oneLine(e.title, compact ? 80 : 120))}` : ""} (${url})`;
    }
    case "click": {
      const label = e.text ? oneLine(e.text, compact ? 60 : 80) : undefined;
      const sel = compact ? compactSelector(e.selector, { hasLabel: !!(label || e.component), tag: e.tag }) : e.selector;
      const coords = !compact && e.x !== undefined ? ` at ${e.x},${e.y}` : "";
      return `Clicked ${e.tag ? `<${e.tag}>` : "element"}${label ? ` ${quote(label)}` : ""}${sel ? ` (${sel})` : ""}${coords}${e.component ? ` · ${componentLabel(e.component)}` : ""}`;
    }
    case "input": {
      const sel = compact ? (compactSelector(e.selector, { tag: e.tag }) ?? ellipsize(e.selector, 48)) : e.selector;
      return `Typed ${quote(oneLine(e.value, 120))} into ${e.tag ? `<${e.tag}> ` : ""}(${sel})`;
    }
  }
}

function headerBlock(h: Record<string, string> | undefined): string | null {
  if (!h || Object.keys(h).length === 0) return null;
  return Object.entries(h)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n      ");
}

function formatStack(stack: string, message: string, origin?: string): string {
  let lines = stack.split("\n");
  // V8 stacks begin with the exact same error message already shown on the summary line.
  const first = lines[0]?.trim();
  const msgFirst = message.split("\n")[0]?.trim();
  if (first && msgFirst && (first === msgFirst || msgFirst.endsWith(first) || first.endsWith(msgFirst))) {
    lines = lines.slice(1);
  }
  const kept = lines.slice(0, 12).map((l) => (origin ? l.replaceAll(`${origin}/`, "/") : l));
  return kept.join("\n    ");
}

/** One event with the details under it, indented. */
export function renderEvent(e: IndexedEvent, opts: RenderOptions = {}): string {
  const lines = [`[${clock(e.ms)} #${e.index}] ${summarize(e, opts)}`];
  const limit = opts.bodyLimit ?? 4096;
  const page = e.pageUrl ? formatUrl(e.pageUrl, { origin: opts.origin }) : undefined;
  const prevPage = opts.prevPageUrl ? formatUrl(opts.prevPageUrl, { origin: opts.origin }) : undefined;
  const pageLine = page && page !== prevPage ? `    page: ${page}` : null;
  if (e.kind === "network") {
    const bodies = opts.bodies ?? "errors";
    const showBody = bodies === "all" || (bodies === "errors" && isFailure(e));
    if (pageLine) lines.push(pageLine);
    if (opts.headers) {
      const reqH = headerBlock(e.requestHeaders);
      const resH = headerBlock(e.responseHeaders);
      if (reqH) lines.push(`    request headers:\n      ${reqH}`);
      if (resH) lines.push(`    response headers:\n      ${resH}`);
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
    if (e.stack) {
      const formatted = formatStack(e.stack, e.message, opts.origin);
      if (formatted) lines.push(`    ${formatted}`);
    }
    if (pageLine) lines.push(pageLine);
  } else if (e.kind !== "navigation" && e.kind !== "tab") {
    if (pageLine) lines.push(pageLine);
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
