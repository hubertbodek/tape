// Tape's local addressing protocol: tape://42, tape://42/slug, tape://42/@0:09, tape://42/@0:09-0:18,
// tape://42/@0:10.100-0:10.400 (milliseconds when the time has them),
// tape://42#12, tape://latest, and tape://r/<id> for unnumbered legacy recordings.
// Pure and zero-dependency so both the daemon/MCP server and the React UI share one implementation.
import type { RecordingMeta } from "./types.ts";

export const ID_RE = /^[a-z0-9]{6,32}$/;
const NUMBER_RE = /^[1-9]\d{0,8}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/i;

/** Command hosts handled by Tape.app's tape:// URL scheme (never interpreted as a recording id). */
export const RESERVED_TAPE_HOSTS = new Set([
  "start",
  "stop",
  "toggle",
  "capture",
  "library",
  "connect",
  "setup",
  "doctor",
  "settings",
  "connect-server",
]);

export class RefError extends Error {
  readonly status = 400;
  readonly code = "INVALID_REF";
  constructor(message: string) {
    super(message);
    this.name = "RefError";
  }
}

export type RefTarget = { kind: "id"; id: string } | { kind: "number"; number: number } | { kind: "latest" };

export interface ParsedRecordingRef {
  target: RefTarget;
  /** Focused timestamp in ms (from @M:SS, @H:MM:SS, @9s, @9000ms, ?at=). */
  atMs?: number;
  /** End of a focused time range in ms (from @0:09-0:18). Always >= atMs when set. */
  toMs?: number;
  /** Focused event index (from #12 or ?event=12). */
  eventIndex?: number;
}

export interface RecordingRefOptions {
  /** Append a descriptive ASCII slug derived from meta.title (e.g. tape://42/coupon-returns-422). Ignored when anchoring a moment. */
  slug?: boolean;
  atMs?: number;
  toMs?: number;
  eventIndex?: number;
}

function safeNonNegMs(ms: number): number | null {
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

/**
 * 9_000 -> "0:09", 83_000 -> "1:23", 3_723_000 -> "1:02:03", 10_100 -> "0:10.100".
 * Milliseconds are written only when they are not zero, so whole-second anchors keep their short form.
 */
export function formatTimeAnchor(ms: number): string {
  const whole = Math.max(0, Math.floor(ms));
  const total = Math.floor(whole / 1000);
  const frac = whole % 1000;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  const clock = h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  return frac ? `${clock}.${String(frac).padStart(3, "0")}` : clock;
}

/**
 * Turns a title into a clean ASCII URL slug (max 40 chars on a word boundary).
 * Returns "" when the title is not a string or has no ASCII letters/digits (e.g. pure CJK or symbols).
 */
export function slugifyTitle(title: unknown, maxLen = 40): string {
  if (typeof title !== "string" || !title) return "";
  const ascii = title
    .replace(/[łŁ]/g, "l")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length <= maxLen) return ascii;
  const cut = ascii.slice(0, maxLen);
  const lastDash = cut.lastIndexOf("-");
  return (lastDash >= 12 ? cut.slice(0, lastDash) : cut).replace(/-+$/, "");
}

/** Canonical tape:// reference for a recording, with optional slug, time/range anchor, or event index. */
export function recordingRef(meta: Pick<RecordingMeta, "id" | "number" | "title">, opts: RecordingRefOptions = {}): string {
  const base = meta.number !== undefined ? `tape://${meta.number}` : `tape://r/${meta.id}`;
  let out = base;
  if (opts.atMs !== undefined) {
    const start = formatTimeAnchor(opts.atMs);
    // The start rounds down and the end up, so an event at 10_100.75 ms (the app's start time has a fraction) stays
    // inside "0:10.100-0:10.101". Two ends a millisecond apart or more never write the same.
    const range = opts.toMs !== undefined && opts.toMs > opts.atMs ? `${start}-${formatTimeAnchor(Math.ceil(opts.toMs))}` : start;
    out += `/@${range}`;
  } else if (opts.slug && typeof meta.title === "string" && meta.title) {
    const slug = slugifyTitle(meta.title);
    if (slug) out += `/${slug}`;
  }
  if (opts.eventIndex !== undefined && Number.isInteger(opts.eventIndex) && opts.eventIndex >= 0) {
    out += `#${opts.eventIndex}`;
  }
  return out;
}

/** Parses one timestamp ("0:09", "1:02:03", "0:09.450", "9s", "9.5s", "9000ms") into a safe non-negative integer ms. */
export function parseSingleTime(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  const msMatch = s.match(/^(\d+)ms$/);
  if (msMatch) return safeNonNegMs(Number(msMatch[1]));
  const secMatch = s.match(/^(\d+(?:\.\d+)?)s$/);
  if (secMatch) return safeNonNegMs(Math.round(Number(secMatch[1]) * 1000));
  const hms = s.match(/^(\d+):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (hms) {
    const h = Number(hms[1]);
    const m = Number(hms[2]);
    const sec = Number(hms[3]);
    if (m >= 60 || sec >= 60) return null;
    const frac = hms[4] ? Number(hms[4].padEnd(3, "0")) : 0;
    return safeNonNegMs(((h * 60 + m) * 60 + sec) * 1000 + frac);
  }
  const mmss = s.match(/^(\d+):(\d{2})(?:\.(\d{1,3}))?$/);
  if (mmss) {
    const m = Number(mmss[1]);
    const sec = Number(mmss[2]);
    if (sec >= 60) return null;
    const frac = mmss[3] ? Number(mmss[3].padEnd(3, "0")) : 0;
    return safeNonNegMs((m * 60 + sec) * 1000 + frac);
  }
  return null;
}

/** Parses "0:09", "0:09-0:18" or "0:10.100-0:10.400" into `{ atMs, toMs? }`. Throws RefError if a range is inverted. */
export function parseTimeAnchor(raw: string): { atMs: number; toMs?: number } | null {
  const trimmed = raw.trim();
  const dash = trimmed.indexOf("-");
  if (dash > 0) {
    const a = parseSingleTime(trimmed.slice(0, dash));
    const b = parseSingleTime(trimmed.slice(dash + 1));
    if (a === null || b === null) return null;
    if (b < a) throw new RefError(`Invalid time range "${trimmed}": end time is before start time`);
    return b > a ? { atMs: a, toMs: b } : { atMs: a };
  }
  const single = parseSingleTime(trimmed);
  return single === null ? null : { atMs: single };
}

function parseTarget(token: string, allowId: boolean): RefTarget | null {
  const lower = token.toLowerCase();
  if (lower === "latest") return { kind: "latest" };
  if (NUMBER_RE.test(lower)) return { kind: "number", number: Number(lower) };
  if (allowId && ID_RE.test(lower) && !RESERVED_TAPE_HOSTS.has(lower)) return { kind: "id", id: lower };
  return null;
}

/** Explicit `/r/<id>` routes always resolve ID_RE tokens as literal recording IDs (never hijacked by numbers or command names). */
function parseExplicitRouteTarget(token: string): RefTarget | null {
  const lower = token.toLowerCase();
  if (ID_RE.test(lower)) return { kind: "id", id: lower };
  return null;
}

function parseEventIndex(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function parseQueryMs(raw: string): { atMs: number; toMs?: number } | null {
  if (/^\d+$/.test(raw)) {
    const n = safeNonNegMs(Number(raw));
    return n === null ? null : { atMs: n };
  }
  return parseTimeAnchor(raw);
}

function splitAnchors(rest: string): { core: string; atMs?: number; toMs?: number; eventIndex?: number } {
  let core = rest;
  let eventIndex: number | undefined;
  let atMs: number | undefined;
  let toMs: number | undefined;

  const hashIdx = core.indexOf("#");
  if (hashIdx !== -1) {
    const frag = core.slice(hashIdx + 1);
    core = core.slice(0, hashIdx);
    if (frag.startsWith("@")) {
      const parsed = parseTimeAnchor(frag.slice(1));
      if (!parsed) throw new RefError(`Invalid time anchor "#${frag}"`);
      atMs = parsed.atMs;
      toMs = parsed.toMs;
    } else if (/^t=/i.test(frag)) {
      const parsed = parseTimeAnchor(frag.slice(2));
      if (!parsed) throw new RefError(`Invalid time anchor "#${frag}"`);
      atMs = parsed.atMs;
      toMs = parsed.toMs;
    } else {
      const idx = parseEventIndex(frag);
      if (idx === undefined) throw new RefError(`Invalid event anchor "#${frag}"`);
      eventIndex = idx;
    }
  }

  // Query string (e.g. ?at=0:09&event=12 or ?at=9000)
  const qIdx = core.indexOf("?");
  if (qIdx !== -1) {
    const params = new URLSearchParams(core.slice(qIdx + 1));
    core = core.slice(0, qIdx);
    const atParam = params.get("at") ?? params.get("t");
    if (atParam && atMs === undefined) {
      const parsed = parseQueryMs(atParam);
      if (parsed) {
        atMs = parsed.atMs;
        toMs = parsed.toMs;
      }
    }
    const toParam = params.get("to");
    if (toParam && atMs !== undefined && toMs === undefined) {
      const parsed = /^\d+$/.test(toParam) ? safeNonNegMs(Number(toParam)) : parseSingleTime(toParam);
      if (parsed !== null && parsed >= atMs) toMs = parsed;
    }
    const evParam = params.get("event");
    if (evParam !== null && eventIndex === undefined) {
      eventIndex = parseEventIndex(evParam);
    }
  }

  // Inline @time or /@time anchor
  const atIdx = core.indexOf("@");
  if (atIdx !== -1) {
    const timeStr = core.slice(atIdx + 1).replace(/\/+$/, "");
    const before = core.slice(0, atIdx).replace(/\/+$/, "");
    const parsed = parseTimeAnchor(timeStr);
    if (!parsed) throw new RefError(`Invalid time anchor "@${timeStr}"`);
    atMs = parsed.atMs;
    toMs = parsed.toMs;
    core = before;
  }

  return { core: core.replace(/\/+$/, ""), atMs, toMs, eventIndex };
}

function parseTapeUri(raw: string): ParsedRecordingRef {
  const afterScheme = raw.slice("tape://".length);
  const { core, atMs, toMs, eventIndex } = splitAnchors(afterScheme);
  const segments = core.split("/").filter(Boolean);
  if (segments.length === 0) throw new RefError(`Missing recording target in "${raw}"`);

  let target: RefTarget | null = null;
  let extra: string[] = [];

  if (segments[0]!.toLowerCase() === "r") {
    if (segments.length < 2) throw new RefError(`Missing recording id after /r/ in "${raw}"`);
    target = parseExplicitRouteTarget(segments[1]!);
    extra = segments.slice(2);
  } else {
    const head = segments[0]!.toLowerCase();
    if (RESERVED_TAPE_HOSTS.has(head)) {
      throw new RefError(`"${raw}" is a Tape command URI, not a recording reference`);
    }
    target = parseTarget(head, true);
    extra = segments.slice(1);
  }

  if (!target) throw new RefError(`Not a Tape recording ref: ${raw}`);
  // Extra path segments may only be a single decorative title slug (never "..", slashes, or punctuation).
  if (extra.length > 1 || (extra.length === 1 && !SLUG_RE.test(extra[0]!))) {
    throw new RefError(`Invalid path in Tape recording ref: ${raw}`);
  }
  return {
    target,
    ...(atMs !== undefined && { atMs }),
    ...(toMs !== undefined && { toMs }),
    ...(eventIndex !== undefined && { eventIndex }),
  };
}

/**
 * Parses a Tape recording reference into a target + optional moment/event anchor.
 * Accepts:
 * - tape://42, tape://42/slug, tape://42/@0:09, tape://42/@0:09-0:18, tape://42/@0:10.100-0:10.400, tape://42@0:09, tape://42#12
 * - tape://latest, tape://r/<id>
 * - shorthand: tape#42, tape:42, #42, 42, latest, bare <id> (plus optional @time / #event)
 * - legacy HTTP links: http://localhost:47823/r/<id> (with optional ?at= / ?event= / #<index>)
 * - a tape://... URI embedded inside brackets or short text (e.g. "[tape://42 · 0:31]")
 */
export function parseRecordingRef(input: string): ParsedRecordingRef {
  const trimmed = input.trim();
  if (!trimmed) throw new RefError("Recording reference is empty");

  // 1. Direct or embedded tape:// URI
  if (/^tape:\/\//i.test(trimmed)) return parseTapeUri(trimmed);
  const embeddedTape = trimmed.match(/tape:\/\/[^\s\]\)>"']+/i);
  if (embeddedTape) return parseTapeUri(embeddedTape[0]!.replace(/[.,;:!?]+$/, ""));

  // 2. Legacy HTTP(S) /r/<id> link (always resolves the /r/<id> segment as a literal recording id)
  const httpMatch = trimmed.match(/^https?:\/\/[^\s]*\/r\/([a-z0-9]{6,32})(?:\/[a-z0-9-]+)?(?:([?#][^\s]*))?$/i);
  if (httpMatch) {
    const target = parseExplicitRouteTarget(httpMatch[1]!);
    if (!target) throw new RefError(`Not a Tape recording id or link: ${input}`);
    const tail = httpMatch[2] ?? "";
    let atMs: number | undefined;
    let toMs: number | undefined;
    let eventIndex: number | undefined;
    const qMatch = tail.match(/\?([^#]*)/);
    if (qMatch) {
      const params = new URLSearchParams(qMatch[1]);
      const atParam = params.get("at");
      if (atParam) {
        const p = parseQueryMs(atParam);
        if (p) {
          atMs = p.atMs;
          toMs = p.toMs;
        }
      }
      const toParam = params.get("to");
      if (toParam && atMs !== undefined && toMs === undefined) {
        const p = /^\d+$/.test(toParam) ? safeNonNegMs(Number(toParam)) : parseSingleTime(toParam);
        if (p !== null && p >= atMs) toMs = p;
      }
      const evParam = params.get("event");
      if (evParam !== null) eventIndex = parseEventIndex(evParam);
    }
    const hMatch = tail.match(/#(.*)$/);
    if (hMatch && eventIndex === undefined) {
      // Non-numeric hashes like #x on legacy URLs are harmlessly ignored; numeric hashes select event index.
      eventIndex = parseEventIndex(hMatch[1]!);
    }
    return {
      target,
      ...(atMs !== undefined && { atMs }),
      ...(toMs !== undefined && { toMs }),
      ...(eventIndex !== undefined && { eventIndex }),
    };
  }

  // 3. Shorthand: tape#42, tape:42, #42, 42, latest, or bare <id> (with optional @time / #event)
  let body = trimmed;
  let prefixed = false;
  if (/^tape[:#]/i.test(body)) {
    prefixed = true;
    body = body.slice(5);
  } else if (body.startsWith("#")) {
    prefixed = true;
    body = body.slice(1);
  }

  if (body.includes("/") || body.includes("\\") || /\s/.test(body)) {
    throw new RefError(`Not a Tape recording ref: ${input}`);
  }
  const { core, atMs, toMs, eventIndex } = splitAnchors(body);
  const target = parseTarget(core, !prefixed || /^tape:/i.test(trimmed));
  if (!target) {
    throw new RefError(`Not a Tape recording ref (expected e.g. tape://42, tape://42/@0:09, tape://42#12, or tape://latest): ${input}`);
  }
  return {
    target,
    ...(atMs !== undefined && { atMs }),
    ...(toMs !== undefined && { toMs }),
    ...(eventIndex !== undefined && { eventIndex }),
  };
}

/** Builds the viewer's relative HTTP path for a resolved recording + optional anchor (e.g. "/r/abc123?at=9000"). */
export function viewerPathFor(id: string, anchor: Pick<ParsedRecordingRef, "atMs" | "toMs" | "eventIndex"> = {}): string {
  const params = new URLSearchParams();
  if (anchor.atMs !== undefined && safeNonNegMs(anchor.atMs) !== null) params.set("at", String(anchor.atMs));
  if (anchor.toMs !== undefined && anchor.atMs !== undefined && safeNonNegMs(anchor.toMs) !== null && anchor.toMs > anchor.atMs)
    params.set("to", String(anchor.toMs));
  if (anchor.eventIndex !== undefined && Number.isSafeInteger(anchor.eventIndex) && anchor.eventIndex >= 0)
    params.set("event", String(anchor.eventIndex));
  const qs = params.toString();
  return `/r/${id}${qs ? `?${qs}` : ""}`;
}
