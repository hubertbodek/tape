import { STREAM_MESSAGE_CHARS, StreamBudget } from "../core/stream.ts";
import type { ClickComponent, StoredEvent, StreamMessage } from "../core/types.ts";

const MAX_BODY = 256 * 1024;
const MAX_TEXT = 16 * 1024;
const KINDS = new Set(["network", "console", "navigation", "tab", "click", "input", "stream"]);
const DIRS = new Set(["in", "out", "info"]);
const LEVELS = new Set(["error", "warn", "info", "log", "debug"]);
const SECRET_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

/**
 * A Tape Server token (apps/server tokens.ts: "tape-" and 64 hex characters). The viewer itself can be on screen while
 * the owner pairs a server or mints a read token for another machine, and a recording of that goes to the server and
 * to agents: the token must not ride along in a request body, a response or a clicked command.
 */
const SERVER_TOKEN = /tape-[0-9a-f]{64}/gi;
const scrub = (s: string) => (s.includes("tape-") ? s.replace(SERVER_TOKEN, "tape-[redacted]") : s);

function str(v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = scrub(typeof v === "string" ? v : JSON.stringify(v));
  return s.length > max ? s.slice(0, max) : s;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function headers(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
    out[k.toLowerCase().slice(0, 200)] = SECRET_HEADERS.test(k) ? "[redacted]" : (str(val, 2000) ?? "");
  }
  return out;
}

function position(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v < 10_000_000 ? v : undefined;
}

const componentName = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : undefined);

/** Component names and a file location, nothing else: anything else the page put there (props, state) is dropped. */
function component(v: unknown): ClickComponent | undefined {
  if (!v || typeof v !== "object") return undefined;
  const c = v as Record<string, unknown>;
  const name = componentName(c.name);
  const stack = Array.isArray(c.stack)
    ? c.stack
        .map(componentName)
        .filter((n): n is string => !!n)
        .slice(-5)
    : [];
  const s = c.source && typeof c.source === "object" ? (c.source as Record<string, unknown>) : undefined;
  const file = s && typeof s.file === "string" ? s.file.trim().slice(0, 1000) : undefined;
  const source = s && file ? { file, line: position(s.line), column: position(s.column) } : undefined;
  if (!name && !stack.length && !source) return undefined;
  return { name, stack: stack.length ? stack : undefined, source };
}

function messages(v: unknown): StreamMessage[] {
  if (!Array.isArray(v)) return [];
  const out: StreamMessage[] = [];
  for (const item of v.slice(0, 500)) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const t = num(m.t);
    if (t === undefined || typeof m.dir !== "string" || !DIRS.has(m.dir)) continue;
    const raw = typeof m.data === "string" ? scrub(m.data) : (str(m.data, STREAM_MESSAGE_CHARS + 1) ?? "");
    out.push({
      t,
      dir: m.dir as StreamMessage["dir"],
      event: str(m.event, 100),
      id: str(m.id, 200),
      data: raw.slice(0, STREAM_MESSAGE_CHARS),
      size: num(m.size),
      truncated: m.truncated === true || raw.length > STREAM_MESSAGE_CHARS || undefined,
      binary: m.binary === true || undefined,
    });
  }
  return out;
}

/**
 * The extension runs inside arbitrary web pages, so its events are untrusted input:
 * keep only known fields, cap sizes, and redact credentials the page may have sent.
 * `streams` carries one recording's per-connection caps across batches.
 */
export function sanitizeEvents(raw: unknown[], sourceId?: string, streams = new StreamBudget()): StoredEvent[] {
  const out: StoredEvent[] = [];
  for (const item of raw.slice(0, 5000)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const t = num(e.t);
    if (t === undefined || typeof e.kind !== "string" || !KINDS.has(e.kind)) continue;
    const base = { t, sourceId, tabId: num(e.tabId), pageUrl: str(e.pageUrl, 2000) };
    switch (e.kind) {
      case "network": {
        const body = str(e.responseBody, MAX_BODY);
        out.push({
          ...base,
          kind: "network",
          requestId: str(e.requestId, 100) ?? `${t}`,
          method: (str(e.method, 16) ?? "GET").toUpperCase(),
          url: str(e.url, 4000) ?? "",
          resourceType: str(e.resourceType, 32) ?? "other",
          status: num(e.status),
          statusText: str(e.statusText, 200),
          durationMs: num(e.durationMs),
          error: str(e.error, 1000),
          requestHeaders: headers(e.requestHeaders),
          requestBody: str(e.requestBody, MAX_BODY),
          responseHeaders: headers(e.responseHeaders),
          responseBody: body,
          responseBodyTruncated:
            e.responseBodyTruncated === true || (typeof e.responseBody === "string" && e.responseBody.length > MAX_BODY) || undefined,
          mimeType: str(e.mimeType, 200),
        });
        break;
      }
      case "console":
        out.push({
          ...base,
          kind: "console",
          level: (typeof e.level === "string" && LEVELS.has(e.level) ? e.level : "log") as "log",
          message: str(e.message, MAX_TEXT) ?? "",
          stack: str(e.stack, MAX_TEXT),
          origin: e.origin === "exception" ? "exception" : "console",
        });
        break;
      case "navigation":
        out.push({ ...base, kind: "navigation", url: str(e.url, 4000) ?? "", transition: str(e.transition, 64) });
        break;
      case "tab":
        out.push({ ...base, kind: "tab", url: str(e.url, 4000) ?? "", title: str(e.title, 300), initial: e.initial === true || undefined });
        break;
      case "click":
        out.push({
          ...base,
          kind: "click",
          selector: str(e.selector, 500) ?? "",
          text: str(e.text, 300),
          tag: str(e.tag, 32),
          x: num(e.x),
          y: num(e.y),
          component: component(e.component),
        });
        break;
      case "input":
        out.push({ ...base, kind: "input", selector: str(e.selector, 500) ?? "", value: str(e.value, 2000) ?? "", tag: str(e.tag, 32) });
        break;
      case "stream": {
        const requestId = str(e.requestId, 100);
        if (!requestId) break;
        const c = e.closed && typeof e.closed === "object" ? (e.closed as Record<string, unknown>) : undefined;
        const closedAt = c ? num(c.t) : undefined;
        const kept = streams.take({ sourceId, tabId: base.tabId, requestId }, messages(e.messages));
        out.push({
          t,
          sourceId,
          tabId: base.tabId,
          kind: "stream",
          requestId,
          messages: kept.length ? kept : undefined,
          total: num(e.total),
          bytes: num(e.bytes),
          status: num(e.status),
          error: str(e.error, 1000),
          closed: c && closedAt !== undefined ? { t: closedAt, code: num(c.code), reason: str(c.reason, 300) } : undefined,
        });
        break;
      }
    }
  }
  return out;
}
