import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clock, vttTime } from "../src/core/format.ts";
import { compactSelector, filterEvents, formatUrl, paginate, primaryOrigin, renderEvent, summarize } from "../src/core/query.ts";
import {
  dropFallbackDuplicates,
  formatTimeAnchor,
  indexEvents,
  parseRecordingRef,
  recordingRef,
  RecordingStore,
  slugifyTitle,
} from "../src/core/store.ts";
import { findTool } from "../src/core/media.ts";
import { buildTimeline, renderOverview } from "../src/core/timeline.ts";
import { parseWhisperJson, toPlainText, toVtt } from "../src/core/transcribe.ts";
import type { RecordingMeta } from "../src/core/types.ts";
import { sanitizeEvents } from "../src/daemon/sanitize.ts";
import { sampleEvents, tempHome } from "./helpers.ts";

const START = 1_800_000_000_000;
const meta: RecordingMeta = {
  id: "abc123def0",
  createdAt: "2026-12-05T10:00:00.000Z",
  startedAtMs: START,
  durationMs: 6000,
  status: "ready",
};
const events = indexEvents(sampleEvents(START), meta);

describe("recording refs", () => {
  it("parses tape:// URIs, slugs, anchors, shorthands, embedded refs, and legacy links", () => {
    expect(parseRecordingRef("tape://42")).toEqual({ target: { kind: "number", number: 42 } });
    expect(parseRecordingRef("tape://42/coupon-returns-422")).toEqual({ target: { kind: "number", number: 42 } });
    expect(parseRecordingRef("tape://42/@0:09")).toEqual({ target: { kind: "number", number: 42 }, atMs: 9000 });
    expect(parseRecordingRef("tape://42/@0:09-0:18")).toEqual({ target: { kind: "number", number: 42 }, atMs: 9000, toMs: 18_000 });
    expect(parseRecordingRef("tape://42@1:02:03.500")).toEqual({ target: { kind: "number", number: 42 }, atMs: 3_723_500 });
    expect(parseRecordingRef("tape://42#12")).toEqual({ target: { kind: "number", number: 42 }, eventIndex: 12 });
    expect(parseRecordingRef("tape://42/coupon-returns-422#12")).toEqual({ target: { kind: "number", number: 42 }, eventIndex: 12 });
    expect(parseRecordingRef("tape://latest")).toEqual({ target: { kind: "latest" } });
    expect(parseRecordingRef("tape://latest/@0:05")).toEqual({ target: { kind: "latest" }, atMs: 5000 });
    expect(parseRecordingRef("tape://r/abc123def0")).toEqual({ target: { kind: "id", id: "abc123def0" } });
    expect(parseRecordingRef("tape://r/abc123def0#4")).toEqual({ target: { kind: "id", id: "abc123def0" }, eventIndex: 4 });
    // Explicit /r/<id> paths always treat ID_RE tokens as literal recording IDs, never numbers or command names.
    expect(parseRecordingRef("tape://r/123456")).toEqual({ target: { kind: "id", id: "123456" } });
    expect(parseRecordingRef("tape://r/library")).toEqual({ target: { kind: "id", id: "library" } });
    expect(parseRecordingRef("http://localhost:47823/r/123456")).toEqual({ target: { kind: "id", id: "123456" } });
    expect(parseRecordingRef("tape://abc123def0")).toEqual({ target: { kind: "id", id: "abc123def0" } });
    expect(parseRecordingRef("Check [tape://42/@0:09], please.")).toEqual({ target: { kind: "number", number: 42 }, atMs: 9000 });
    expect(parseRecordingRef("tape#42")).toEqual({ target: { kind: "number", number: 42 } });
    expect(parseRecordingRef("tape:42#7")).toEqual({ target: { kind: "number", number: 42 }, eventIndex: 7 });
    expect(parseRecordingRef("#42")).toEqual({ target: { kind: "number", number: 42 } });
    expect(parseRecordingRef("42")).toEqual({ target: { kind: "number", number: 42 } });
    expect(parseRecordingRef("latest")).toEqual({ target: { kind: "latest" } });
    expect(parseRecordingRef("abc123def0")).toEqual({ target: { kind: "id", id: "abc123def0" } });
    expect(parseRecordingRef("http://localhost:47823/r/abc123def0")).toEqual({ target: { kind: "id", id: "abc123def0" } });
    expect(parseRecordingRef("https://tape.example.com/r/abc123def0?t=12#x")).toEqual({ target: { kind: "id", id: "abc123def0" } });
    expect(parseRecordingRef("http://localhost:47823/r/abc123def0?at=9000#5")).toEqual({
      target: { kind: "id", id: "abc123def0" },
      atMs: 9000,
      eventIndex: 5,
    });
  });

  it("rejects traversal, command hosts, invalid ranges, and junk", () => {
    for (const bad of [
      "",
      "../../etc/passwd",
      "tape://start",
      "tape://settings",
      "tape://0",
      "tape://42/../etc",
      "tape://42/@0:20-0:10",
      "tape://42/@999999999999999999999ms",
      "tape://42#abc",
      "tape://r/",
      "#0",
    ]) {
      expect(() => parseRecordingRef(bad), bad).toThrow();
    }
  });

  it("formats canonical refs and ASCII slugs", () => {
    expect(slugifyTitle("Zamówienie się nie zapisuje — Łódź")).toBe("zamowienie-sie-nie-zapisuje-lodz");
    expect(slugifyTitle("結帳頁面錯誤")).toBe("");
    expect(slugifyTitle(123 as unknown)).toBe("");
    expect(recordingRef({ id: "abc123def0", number: 42 })).toBe("tape://42");
    expect(recordingRef({ id: "abc123def0", number: 42, title: "Coupon returns 422" }, { slug: true })).toBe(
      "tape://42/coupon-returns-422",
    );
    expect(recordingRef({ id: "abc123def0", number: 42, title: "結帳頁面錯誤" }, { slug: true })).toBe("tape://42");
    expect(recordingRef({ id: "abc123def0", number: 42, title: "Coupon returns 422" }, { slug: true, atMs: 9000 })).toBe("tape://42/@0:09");
    expect(recordingRef({ id: "abc123def0", number: 42 }, { atMs: 9000, toMs: 18_000 })).toBe("tape://42/@0:09-0:18");
    expect(recordingRef({ id: "abc123def0", number: 42 }, { eventIndex: 12 })).toBe("tape://42#12");
    expect(recordingRef({ id: "abc123def0" })).toBe("tape://r/abc123def0");
  });

  it("keeps milliseconds in time anchors, and whole seconds in today's form", () => {
    const ref42 = { id: "abc123def0", number: 42 };
    expect(formatTimeAnchor(9000)).toBe("0:09");
    expect(formatTimeAnchor(83_000)).toBe("1:23");
    expect(formatTimeAnchor(3_723_000)).toBe("1:02:03");
    expect(formatTimeAnchor(10_100)).toBe("0:10.100");
    expect(formatTimeAnchor(9_805)).toBe("0:09.805");
    expect(formatTimeAnchor(3_723_050)).toBe("1:02:03.050");
    // Sub-millisecond noise is dropped, never rounded up into the next second.
    expect(formatTimeAnchor(9999.9)).toBe("0:09.999");
    expect(formatTimeAnchor(-5)).toBe("0:00");

    // The demo recording: click at 9.8 s, HTTP 500 at 10.1 s, console error at 10.4 s.
    expect(recordingRef(ref42, { atMs: 9800, toMs: 10_100 })).toBe("tape://42/@0:09.800-0:10.100");
    expect(recordingRef(ref42, { atMs: 10_100, toMs: 10_400 })).toBe("tape://42/@0:10.100-0:10.400");
    expect(recordingRef(ref42, { atMs: 10_100 })).toBe("tape://42/@0:10.100");
    // Ends round outward, so two ends under a millisecond apart still write a range, never "0:10-0:10".
    expect(recordingRef(ref42, { atMs: 10_000.2, toMs: 10_000.7 })).toBe("tape://42/@0:10-0:10.001");
  });

  it("reads precise ranges back exactly, and old second-only refs as before", () => {
    const ref42 = { id: "abc123def0", number: 42 };
    for (const [atMs, toMs] of [
      [9800, 10_100],
      [10_100, 10_400],
      [9000, 14_000],
      [0, 999],
      [59_999, 3_600_001],
    ] as const) {
      expect(parseRecordingRef(recordingRef(ref42, { atMs, toMs }))).toEqual({ target: { kind: "number", number: 42 }, atMs, toMs });
    }
    expect(parseRecordingRef("tape://1/@0:10.100-0:10.400")).toEqual({ target: { kind: "number", number: 1 }, atMs: 10_100, toMs: 10_400 });
    expect(parseRecordingRef("tape://1/@0:09-0:10")).toEqual({ target: { kind: "number", number: 1 }, atMs: 9000, toMs: 10_000 });
    // A second-only ref whose ends write the same is a moment, as it always was.
    expect(parseRecordingRef("tape://1/@0:10-0:10")).toEqual({ target: { kind: "number", number: 1 }, atMs: 10_000 });
    expect(parseRecordingRef("tape://1/@1:02:03-1:02:04")).toEqual({
      target: { kind: "number", number: 1 },
      atMs: 3_723_000,
      toMs: 3_724_000,
    });
    expect(() => parseRecordingRef("tape://1/@0:10.400-0:10.100")).toThrow(/end time is before start time/);
  });

  it("focuses exactly the copied range: click 1.5 s to the 500 at 1.6 s, not the console error at 1.7 s", () => {
    const m7 = { ...meta, number: 7 };
    const focusOf = (ref: string) => {
      const text = renderOverview(m7, events, [], parseRecordingRef(ref));
      return text.slice(text.indexOf("## Focused"), text.indexOf("## Timeline"));
    };
    const ref = recordingRef(m7, { atMs: 1500, toMs: 1600 });
    expect(ref).toBe("tape://7/@0:01.500-0:01.600");
    const focus = focusOf(ref);
    expect(focus).toContain("## Focused moment (0:01.500–0:01.600)");
    expect(focus).toContain('Clicked <button> "Save"');
    expect(focus).toContain("POST /api/settings → 500");
    expect(focus).not.toContain("Save failed");
    expect(focus).toContain("Focused window: 1500–1600 ms");
    // Whole seconds read as before.
    expect(focusOf("tape://7/@0:01-0:03")).toContain("## Focused moment (0:01–0:03)");
  });

  it("keeps an event inside its range when the recording's start time has a fraction, as the app's does", () => {
    // Tape.app sends startedAtMs as a Double, so every event's ms has the same fraction.
    const m7 = { ...meta, number: 7, startedAtMs: START - 0.25 };
    const fractional = indexEvents(sampleEvents(START), m7);
    const click = fractional.find((e) => e.kind === "click")!;
    const failed = fractional.find((e) => e.kind === "network" && e.status === 500)!;
    expect([click.ms, failed.ms]).toEqual([1500.25, 1600.25]);

    const ref = recordingRef(m7, { atMs: click.ms, toMs: failed.ms });
    expect(ref).toBe("tape://7/@0:01.500-0:01.601");
    const text = renderOverview(m7, fractional, [], parseRecordingRef(ref));
    const focus = text.slice(text.indexOf("## Focused"), text.indexOf("## Timeline"));
    expect(focus).toContain("POST /api/settings → 500");
    expect(focus).not.toContain("Save failed");
  });
});

describe("findTool", () => {
  it("prefers the app's bundled tool over PATH, and the TAPE_* override over both", () => {
    const root = mkdtempSync(join(tmpdir(), "tape-findtool-"));
    const [bundled, onPath] = [join(root, "bundled"), join(root, "path")];
    for (const dir of [bundled, onPath]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "ffmpeg"), "");
      chmodSync(join(dir, "ffmpeg"), 0o755);
    }
    const saved = { PATH: process.env.PATH, TAPE_FFMPEG: process.env.TAPE_FFMPEG };
    try {
      process.env.PATH = onPath;
      delete process.env.TAPE_FFMPEG;
      expect(findTool("ffmpeg", "TAPE_FFMPEG", bundled)).toBe(join(bundled, "ffmpeg"));
      expect(findTool("ffmpeg", "TAPE_FFMPEG", undefined)).toBe(join(onPath, "ffmpeg"));
      expect(findTool("ffmpeg", "TAPE_FFMPEG", join(root, "missing"))).toBe(join(onPath, "ffmpeg"));
      process.env.TAPE_FFMPEG = "/custom/ffmpeg";
      expect(findTool("ffmpeg", "TAPE_FFMPEG", bundled)).toBe("/custom/ffmpeg");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("indexEvents", () => {
  it("sorts, drops events outside the window and indexes from 0", () => {
    expect(events.map((e) => e.index)).toEqual(events.map((_, i) => i));
    expect(events.some((e) => e.kind === "console" && e.message === "old noise")).toBe(false);
    expect(events[0]!.ms).toBe(200);
    expect(events.every((e, i) => i === 0 || e.ms >= events[i - 1]!.ms)).toBe(true);
  });
});

describe("dropFallbackDuplicates", () => {
  it("keeps the hook's copy of a request and fallbacks nobody else reported", () => {
    const hook = {
      kind: "network" as const,
      t: 1000,
      requestId: "f1",
      method: "GET",
      url: "http://x/api/a",
      resourceType: "fetch",
      status: 200,
      responseBody: "{}",
    };
    const dup = {
      kind: "network" as const,
      t: 1012,
      requestId: "w99",
      method: "GET",
      url: "http://x/api/a",
      resourceType: "xhr",
      status: 200,
    };
    const second = { ...dup, t: 1500, requestId: "w100" }; // a second call the hook did not see
    const other = { ...dup, url: "http://x/api/b", requestId: "w101" };
    const doc = {
      kind: "network" as const,
      t: 900,
      requestId: "w1",
      method: "GET",
      url: "http://x/",
      resourceType: "document",
      status: 200,
    };
    expect(dropFallbackDuplicates([doc, hook, dup, second, other]).map((e) => (e as { requestId: string }).requestId)).toEqual([
      "w1",
      "f1",
      "w100",
      "w101",
    ]);
  });
});

describe("filterEvents", () => {
  it("filters failures by status class", () => {
    const failed = filterEvents(events, { statusCode: ["5xx"] });
    expect(failed).toHaveLength(1);
    expect(failed[0]!.kind === "network" && failed[0]!.url).toContain("/api/settings");
  });
  it("hides assets unless asked", () => {
    expect(filterEvents(events, { types: ["network"] }).map((e) => e.kind === "network" && e.requestId)).toEqual(["r1", "r2", "r3"]);
    expect(filterEvents(events, { types: ["network"], assets: true })).toHaveLength(4);
  });
  it("combines filters with AND and values with OR", () => {
    expect(filterEvents(events, { method: ["get", "PUT"], host: ["localhost:3000"] })).toHaveLength(2);
    expect(filterEvents(events, { logLevel: ["error"] })).toHaveLength(1);
    expect(filterEvents(events, { types: ["user"] }).map((e) => e.kind)).toEqual(["navigation", "click", "input"]);
    expect(filterEvents(events, { fromMs: 1500, toMs: 1700 }).map((e) => e.kind)).toEqual(["click", "network", "console"]);
  });
  it("reads by index", () => {
    expect(filterEvents(events, { index: [0, 2] }).map((e) => e.index)).toEqual([0, 2]);
  });
  it("paginates with a cursor", () => {
    const p1 = paginate([1, 2, 3, 4, 5], 2);
    expect(p1).toEqual({ items: [1, 2], total: 5, next: 2 });
    expect(paginate([1, 2, 3, 4, 5], 2, 4)).toEqual({ items: [5], total: 5, next: undefined });
  });
});

describe("renderEvent", () => {
  const failed = events.find((e) => e.kind === "network" && e.status === 500)!;
  const ok = events.find((e) => e.kind === "network" && e.status === 200)!;
  it("shows bodies of failed requests by default and strips standard statusText", () => {
    const text = renderEvent(failed);
    expect(text).toMatch(/^\[0:01 #\d+\] POST http:\/\/localhost:3000\/api\/settings → 500 \(fetch, 42 ms\)/);
    expect(text).toContain('response body (application/json): {"error":"db timeout"}');
    expect(text).toContain('request body: {"theme":"dark"}');
    expect(renderEvent(ok)).not.toContain("response body");
  });
  it("adds headers when present, omits empty header blocks, and deduplicates page URLs", () => {
    const withHeaders = renderEvent(failed, { bodies: "all", headers: true });
    expect(withHeaders).toContain("request headers:\n      content-type: application/json");
    expect(withHeaders).toContain("response headers:\n      content-type: application/json");
    // Empty headers on `ok` emit no `(none)` noise.
    const noHeaders = renderEvent(ok, { bodies: "all", headers: true });
    expect(noHeaders).toContain('response body (application/json): {"id":1}');
    expect(noHeaders).not.toContain("(none)");
    expect(noHeaders).not.toContain("headers:");
    // Repeated page URLs are omitted when prevPageUrl matches (including origin with or without trailing slash).
    const click = events.find((e) => e.kind === "click")!;
    expect(renderEvent(click, { prevPageUrl: "http://localhost:3000/settings" })).not.toContain("page:");
    expect(renderEvent(click, { prevPageUrl: "http://localhost:3000/other", origin: "http://localhost:3000" })).toContain(
      "    page: /settings",
    );
    expect(
      renderEvent({ ...ok, pageUrl: "http://localhost:3000" }, { prevPageUrl: "http://localhost:3000/", origin: "http://localhost:3000" }),
    ).not.toContain("page:");
  });
  it("compacts noisy CSS selector chains while preserving semantic hooks and origin factoring", () => {
    expect(
      compactSelector("aside.flex.min-h-0:nth-of-type(2) > div.gap-2 > button.group\\/button.inline-flex:nth-of-type(1)", {
        hasLabel: true,
        tag: "button",
      }),
    ).toBeUndefined();
    expect(compactSelector("div.flex > button#save:nth-of-type(1)", { hasLabel: true, tag: "button" })).toBe("button#save");
    expect(compactSelector('div.flex > button[data-testid="save"]', { hasLabel: true, tag: "button" })).toBe('button[data-testid="save"]');
    expect(compactSelector("html.h-full > body.bg-background > div.fixed.inset-0:nth-of-type(3)", { hasLabel: false, tag: "div" })).toBe(
      "div.fixed.inset-0",
    );
    expect(primaryOrigin(events)).toBe("http://localhost:3000");
    expect(formatUrl("http://localhost:3000/api/settings?a=1", { origin: "http://localhost:3000" })).toBe("/api/settings?a=1");
    expect(formatUrl("wss://localhost:3000/ws", { origin: "http://localhost:3000" })).toBe("wss://localhost:3000/ws");
    expect(formatUrl(`https://yt.test/qoe?${"a=1&".repeat(100)}`, { maxUrl: 50 })).toMatch(/^https:\/\/yt\.test\/qoe\?.*…$/);
    expect(
      summarize(
        events.find((e) => e.kind === "click")!,
        { compact: true },
      ),
    ).toBe('Clicked <button> "Save" (button#save)');
  });
});

describe("timeline", () => {
  const transcript = [
    { startMs: 1000, endMs: 2500, text: "Klikam zapisz" },
    { startMs: 3000, endMs: 4000, text: "i nic." },
  ];
  it("merges voiceover with events and collapses repeated requests", () => {
    const lines = buildTimeline(meta, events, transcript);
    expect(lines[0]).toBe("[0:00] Recording started");
    expect(lines.at(-1)).toBe("[0:06] Recording stopped");
    expect(lines).toContain('[0:01] Voiceover: "Klikam zapisz"');
    const me = lines.filter((l) => l.includes("/api/me"));
    expect(me).toHaveLength(1);
    expect(me[0]).toMatch(/\(×2, last \[0:02 #\d+\]\)$/);
    expect(lines.some((l) => l.includes("logo.png"))).toBe(false);
    expect(lines.some((l) => l.includes("rendered settings"))).toBe(false);
    expect(lines.some((l) => l.includes("console.error: Save failed"))).toBe(true);
  });
  it("collapses failed asset directory floods, consecutive identical clicks, and duplicate history navigations", () => {
    const noisy = indexEvents(
      [
        { kind: "navigation", t: START + 100, url: "http://localhost:3000/ads", transition: "reload" },
        { kind: "navigation", t: START + 150, url: "http://localhost:3000/ads", transition: "history" },
        { kind: "click", t: START + 500, selector: "div.flex > button.btn", text: "Next", tag: "button", x: 10, y: 20 },
        { kind: "click", t: START + 600, selector: "div.flex > button.btn", text: "Next", tag: "button", x: 12, y: 22 },
        {
          kind: "network",
          t: START + 800,
          requestId: "i1",
          method: "GET",
          url: "https://cdn.test/thumbs/a1.webp",
          resourceType: "image",
          status: 404,
          statusText: "HTTP/1.1 404",
          durationMs: 10,
        },
        {
          kind: "network",
          t: START + 820,
          requestId: "i2",
          method: "GET",
          url: "https://cdn.test/thumbs/b2.webp",
          resourceType: "image",
          status: 404,
          statusText: "HTTP/1.1 404",
          durationMs: 12,
        },
      ],
      meta,
    );
    const lines = buildTimeline(meta, noisy, null, undefined, { origin: "http://localhost:3000" });
    expect(lines.filter((l) => l.includes("Navigated to"))).toEqual(["[0:00 #0] Navigated to /ads (reload)"]);
    expect(lines.filter((l) => l.includes("Clicked"))).toEqual(['[0:00 #2] Clicked <button> "Next" (×2, last [0:00 #3])']);
    expect(lines.filter((l) => l.includes("cdn.test/thumbs/"))).toEqual([
      "[0:00 #4] GET https://cdn.test/thumbs/a1.webp → 404 (image, 10 ms) (×2 similar, last [0:00 #5])",
    ]);
  });
  it("renders a compact overview with tape:// ref, Origin factoring, and focused anchors", () => {
    const numbered = { ...meta, number: 7, title: "Save failed" };
    const text = renderOverview(numbered, events, transcript);
    expect(text).toContain("# Tape #7: Save failed");
    expect(text).toContain("tape://7 (id: abc123def0)");
    expect(text).toContain("Origin: http://localhost:3000");
    expect(text).toContain("## Timeline");
    expect(text).toContain("POST /api/settings → 500 (fetch, 42 ms)");
    expect(text).not.toContain("## Reading more");
    expect(
      renderOverview({ ...meta, captureScope: "activeTab", sources: [{ id: "s", name: "Helium", kind: "chromium" }] }, events, null),
    ).toContain("Helium (active tab)");

    const failed = events.find((e) => e.kind === "network" && e.status === 500)!;
    const focusedEvent = renderOverview(numbered, events, transcript, { eventIndex: failed.index });
    expect(focusedEvent).toContain(`## Focused event (#${failed.index})`);
    expect(focusedEvent).toContain('{"error":"db timeout"}');
    expect(focusedEvent).toContain(`Frame timestamp: ${failed.ms} ms`);

    const focusedMoment = renderOverview(numbered, events, transcript, { atMs: 1500 });
    // The header names the moment as its ref writes it (tape://7/@0:01.500).
    expect(focusedMoment).toContain("## Focused moment (0:01.500)");
    expect(focusedMoment).toContain('Voiceover: "Klikam zapisz"');
    expect(focusedMoment).toContain("Frame timestamp: 1500 ms");
  });
});

describe("transcript", () => {
  it("parses whisper JSON and drops non-speech markers", () => {
    const parsed = parseWhisperJson({
      result: { language: "pl" },
      transcription: [
        { offsets: { from: 0, to: 1200 }, text: " Cześć," },
        { offsets: { from: 1200, to: 2000 }, text: " [BLANK_AUDIO]" },
        { offsets: { from: 2000, to: 3000 }, text: " to jest test." },
      ],
    });
    expect(parsed.language).toBe("pl");
    expect(parsed.segments).toEqual([
      { startMs: 0, endMs: 1200, text: "Cześć," },
      { startMs: 2000, endMs: 3000, text: "to jest test." },
    ]);
    expect(toPlainText(parsed.segments)).toBe("Cześć, to jest test.");
    expect(toVtt(parsed.segments)).toContain("00:00:02.000 --> 00:00:03.000\nto jest test.");
  });
  it("formats clocks", () => {
    expect(clock(83_450)).toBe("1:23");
    expect(clock(83_450, true)).toBe("1:23.450");
    expect(vttTime(3_723_004)).toBe("01:02:03.004");
  });
});

describe("sanitizeEvents", () => {
  it("keeps known fields, redacts credentials, drops junk", () => {
    const out = sanitizeEvents(
      [
        {
          kind: "network",
          t: 1,
          method: "post",
          url: "http://x/api",
          resourceType: "fetch",
          requestHeaders: { Authorization: "Bearer s3cret", "X-Trace": "1" },
          evil: "x",
        },
        { kind: "script", t: 1 },
        { kind: "console", t: "nope" },
        null,
        { kind: "console", t: 2, level: "fatal", message: { a: 1 } },
      ],
      "src1",
    );
    expect(out).toHaveLength(2);
    const net = out[0]!;
    expect(net.kind === "network" && net.method).toBe("POST");
    expect(net.kind === "network" && net.requestHeaders).toEqual({ authorization: "[redacted]", "x-trace": "1" });
    expect("evil" in net).toBe(false);
    expect(net.sourceId).toBe("src1");
    const con = out[1]!;
    expect(con.kind === "console" && con.level).toBe("log");
    expect(con.kind === "console" && con.message).toBe('{"a":1}');
  });

  it("never keeps the token of a remote machine, wherever the page put it", () => {
    // The viewer is a page too: a machine can be added while a recording runs.
    const token = `tape-${"ab12".repeat(16)}`;
    const out = sanitizeEvents([
      {
        kind: "network",
        t: 1,
        method: "POST",
        url: "http://localhost:47823/api/machines",
        resourceType: "fetch",
        requestBody: JSON.stringify({ name: "Linux box", token }),
        responseBody: {
          headers: { Authorization: `Bearer ${token}` },
          agents: [{ text: `claude mcp add --header "Authorization: Bearer ${token}"` }],
        },
      },
      { kind: "click", t: 2, selector: "button", text: `Copy claude mcp add … Bearer ${token}` },
      { kind: "console", t: 3, level: "log", message: `minted ${token}` },
    ]);
    expect(out).toHaveLength(3);
    expect(JSON.stringify(out)).not.toContain(token);
    expect(JSON.stringify(out).match(/tape-\[redacted\]/g)).toHaveLength(5);
    // Text that only looks similar stays.
    const [kept] = sanitizeEvents([{ kind: "console", t: 1, level: "log", message: "tape-recorder tape-abc123" }]);
    expect(kept!.kind === "console" && kept!.message).toBe("tape-recorder tape-abc123");
  });

  it("keeps tab switches with their URL and title", () => {
    const [tab, first] = sanitizeEvents([
      { kind: "tab", t: 5, tabId: 3, url: "https://erli.pl/produkt/1", title: "Mini komputer", initial: "yes", extra: 1 },
      { kind: "tab", t: 6, tabId: 4, url: "https://x.com", initial: true },
    ]);
    expect(tab).toEqual({
      kind: "tab",
      t: 5,
      tabId: 3,
      url: "https://erli.pl/produkt/1",
      title: "Mini komputer",
      initial: undefined,
      sourceId: undefined,
      pageUrl: undefined,
    });
    expect(first).toMatchObject({ kind: "tab", url: "https://x.com", initial: true });
  });
});

describe("click components", () => {
  it("keeps component names and a source location, and drops anything else the page sent", () => {
    const [click, bare] = sanitizeEvents([
      {
        kind: "click",
        t: 7,
        selector: "button.save",
        component: {
          name: "SaveButton",
          stack: ["App", "Layout", "Settings", "BillingCard", "Form", "SaveButton", 42, ""],
          source: { file: "src/views/Billing.tsx", line: 142, column: 9, props: { token: "s3cret" } },
          props: { token: "s3cret" },
          state: [1, 2],
        },
      },
      { kind: "click", t: 8, selector: "a", component: { stack: [], source: { file: 12, line: -1 } } },
    ]);
    expect(click).toMatchObject({
      component: {
        name: "SaveButton",
        stack: ["Layout", "Settings", "BillingCard", "Form", "SaveButton"],
        source: { file: "src/views/Billing.tsx", line: 142, column: 9 },
      },
    });
    expect(JSON.stringify(click)).not.toContain("s3cret");
    expect(bare).toMatchObject({ kind: "click", selector: "a" });
    expect(bare!.kind === "click" && bare!.component).toBeUndefined();
  });

  it("shows the components and the source file in the timeline and in event details", () => {
    const [click] = indexEvents(
      [
        {
          kind: "click",
          t: START + 1000,
          selector: 'button[data-testid="save"]',
          text: "Save",
          tag: "button",
          x: 10,
          y: 20,
          pageUrl: "http://localhost:5173/billing",
          component: {
            name: "SaveButton",
            stack: ["BillingCard", "SaveButton"],
            source: { file: "src/views/Billing.tsx", line: 142, column: 9 },
          },
        },
      ],
      meta,
    );
    expect(renderEvent(click!)).toBe(
      [
        '[0:01 #0] Clicked <button> "Save" (button[data-testid="save"]) at 10,20 · <BillingCard > SaveButton> src/views/Billing.tsx:142:9',
        "    page: http://localhost:5173/billing",
      ].join("\n"),
    );
    expect(buildTimeline(meta, [click!], null).join("\n")).toContain("<BillingCard > SaveButton> src/views/Billing.tsx:142:9");
  });
});

describe("tab events", () => {
  const tabs = indexEvents(
    [
      { kind: "tab", t: START + 100, tabId: 1, url: "https://x.com/theo", title: "Theo", initial: true },
      { kind: "tab", t: START + 2000, tabId: 2, url: "https://erli.pl/produkt/1", title: "Mini komputer" },
    ],
    meta,
  );

  it("reads as where the user was and where they went", () => {
    expect(renderEvent(tabs[0]!)).toBe('[0:00 #0] On tab "Theo" (https://x.com/theo)');
    expect(renderEvent(tabs[1]!)).toBe('[0:02 #1] Switched to tab "Mini komputer" (https://erli.pl/produkt/1)');
  });

  it("counts as a user action and shows in the timeline", () => {
    expect(filterEvents(tabs, { types: ["user"] })).toHaveLength(2);
    expect(buildTimeline(meta, tabs, null).join("\n")).toContain('Switched to tab "Mini komputer"');
  });
});

describe("RecordingStore", () => {
  it("creates, assigns monotonic numbers, resolves refs, appends, lists and survives a torn last line", async () => {
    const home = await tempHome();
    const store = new RecordingStore(home);
    const m1 = await store.create({ startedAtMs: START });
    const m2 = await store.create({ startedAtMs: START + 1000 });
    expect(m1.status).toBe("recording");
    expect(m1.number).toBe(1);
    expect(m2.number).toBe(2);

    // Deleting #2 never reuses number 2; next recording is #3.
    rmSync(store.dir(m2.id), { recursive: true, force: true });
    const m3 = await store.create({ startedAtMs: START + 2000 });
    expect(m3.number).toBe(3);

    // Removing .counter recovers from existing recordings without colliding.
    rmSync(join(store.root, ".counter"), { force: true });
    const m4 = await store.create({ startedAtMs: START + 3000 });
    expect(m4.number).toBe(4);

    // Concurrent creates across separate store instances (simulating separate processes) never collide.
    const stores = [store, new RecordingStore(home), new RecordingStore(home), new RecordingStore(home)];
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) => stores[i % stores.length]!.create({ startedAtMs: START + (4 + i) * 1000 })),
    );
    expect(created.map((m) => m.number).sort((a, b) => a! - b!)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);

    // A stale .counter lower than existing recordings/claims never causes duplicate numbers.
    writeFileSync(join(store.root, ".counter"), "2\n");
    const m13 = await store.create({ startedAtMs: START + 12_000 });
    expect(m13.number).toBe(13);

    // Resolving by tape:// number, latest (skips live recording when a finished one exists), and bare id.
    await store.updateMeta(m1.id, (mm) => {
      mm.status = "ready";
    });
    expect((await store.resolve("tape://1")).meta.id).toBe(m1.id);
    expect((await store.resolve("tape://latest")).meta.id).toBe(m1.id);
    expect((await store.resolve(m1.id)).meta.id).toBe(m1.id);

    await store.appendEvents(m1.id, sampleEvents(START).slice(0, 3));
    const { appendFile } = await import("node:fs/promises");
    await appendFile(store.file(m1.id, "events.jsonl"), '{"kind":"cons');
    expect(await store.readRawEvents(m1.id)).toHaveLength(3);
    expect((await store.list()).map((x) => x.id)).toContain(m1.id);
    await expect(store.readMeta("zzzzzzzzzz")).rejects.toThrow(/not found/);
    await expect(store.resolve("tape://999")).rejects.toThrow(/Recording #999 not found/);
  });

  it("waitUntilProcessed polls until status leaves processing", async () => {
    const store = new RecordingStore(await tempHome());
    const m = await store.create({ startedAtMs: START });
    await store.updateMeta(m.id, (mm) => {
      mm.status = "processing";
    });
    setTimeout(() => {
      void store.updateMeta(m.id, (mm) => {
        mm.status = "ready";
      });
    }, 60);
    // Waits far longer than the 60 ms the update takes, so a slow runner still sees it within the wait.
    const done = await store.waitUntilProcessed(m.id, { timeoutMs: 50_000, pollMs: 20 });
    expect(done.status).toBe("ready");

    // Deleting a recording while waiting aborts immediately instead of polling to timeout.
    const gone = await store.create({ startedAtMs: START + 1000 });
    await store.updateMeta(gone.id, (mm) => {
      mm.status = "processing";
    });
    setTimeout(() => {
      rmSync(store.dir(gone.id), { recursive: true, force: true });
    }, 30);
    await expect(store.waitUntilProcessed(gone.id, { timeoutMs: 50_000, pollMs: 20 })).rejects.toThrow(/not found/);
  });
});

describe("RecordingStore.updateMeta", () => {
  it("applies overlapping updates of one recording one after another, so none is lost", async () => {
    const store = new RecordingStore(await tempHome());
    const { id } = await store.create({ startedAtMs: Date.UTC(2026, 11, 5), title: "Concurrent" });
    // Each update reads meta.json and writes it back: unqueued, they all read the same empty list.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.updateMeta(id, (m) => {
          m.sources = [...(m.sources ?? []), { id: `ext${i}`, name: `Browser ${i}`, kind: "chromium" }];
        }),
      ),
    );
    const meta = await store.readMeta(id);
    expect(meta.sources?.map((s) => s.id).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `ext${i}`).sort());
  });
});

describe("RecordingStore.updateMeta", () => {
  it("applies overlapping updates of one recording one after another, so none is lost", async () => {
    const store = new RecordingStore(await tempHome());
    const { id } = await store.create({ startedAtMs: Date.UTC(2026, 11, 5), title: "Concurrent" });
    // Each update reads meta.json and writes it back: unqueued, they all read the same empty list.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.updateMeta(id, (m) => {
          m.sources = [...(m.sources ?? []), { id: `ext${i}`, name: `Browser ${i}`, kind: "chromium" }];
        }),
      ),
    );
    const meta = await store.readMeta(id);
    expect(meta.sources?.map((s) => s.id).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `ext${i}`).sort());
  });
});
