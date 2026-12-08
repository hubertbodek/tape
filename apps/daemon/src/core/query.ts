import { clock, oneLine, quote, truncate } from "./format.ts";
import type { ClickComponent, EventKind, IndexedEvent, NetworkEvent, SourceLocation } from "./types.ts";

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
  return e.resourceType === "fetch" || e.resourceType === "xhr" || e.resourceType === "document" || e.resourceType === "websocket";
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

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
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
    if (f.fromMs !== undefined && e.ms < f.fromMs) return false;
    if (f.toMs !== undefined && e.ms > f.toMs) return false;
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

/** The one-line summary used in timelines and listings. */
export function summarize(e: IndexedEvent): string {
  switch (e.kind) {
    case "network": {
      const status = e.error
        ? `failed: ${e.error}`
        : e.status !== undefined
          ? `${e.status}${e.statusText ? " " + e.statusText : ""}`
          : "pending";
      const extra = [e.resourceType, e.durationMs !== undefined ? `${Math.round(e.durationMs)} ms` : undefined].filter(Boolean).join(", ");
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
