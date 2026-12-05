import type { CapturedEvent } from "../core/types.ts";

const MAX_BODY = 256 * 1024;
const MAX_TEXT = 16 * 1024;
const KINDS = new Set(["network", "console", "navigation", "tab", "click", "input"]);
const LEVELS = new Set(["error", "warn", "info", "log", "debug"]);
const SECRET_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

function str(v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = typeof v === "string" ? v : JSON.stringify(v);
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

/**
 * The extension runs inside arbitrary web pages, so its events are untrusted input:
 * keep only known fields, cap sizes, and redact credentials the page may have sent.
 */
export function sanitizeEvents(raw: unknown[], sourceId?: string): CapturedEvent[] {
  const out: CapturedEvent[] = [];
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
        });
        break;
      case "input":
        out.push({ ...base, kind: "input", selector: str(e.selector, 500) ?? "", value: str(e.value, 2000) ?? "", tag: str(e.tag, 32) });
        break;
    }
  }
  return out;
}
