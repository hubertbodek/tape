import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clock, vttTime } from "../src/core/format.ts";
import { filterEvents, paginate, renderEvent } from "../src/core/query.ts";
import { dropFallbackDuplicates, indexEvents, parseRecordingRef, RecordingStore } from "../src/core/store.ts";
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
  it("accepts ids and links", () => {
    expect(parseRecordingRef("abc123def0")).toBe("abc123def0");
    expect(parseRecordingRef("http://localhost:47823/r/abc123def0")).toBe("abc123def0");
    expect(parseRecordingRef("https://tape.example.com/r/abc123def0?t=12#x")).toBe("abc123def0");
    expect(() => parseRecordingRef("../../etc/passwd")).toThrow();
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
  it("shows bodies of failed requests by default", () => {
    const text = renderEvent(failed);
    expect(text).toMatch(/^\[0:01 #\d+\] POST http:\/\/localhost:3000\/api\/settings → 500 Internal Server Error \(fetch, 42 ms\)/);
    expect(text).toContain('response body (application/json): {"error":"db timeout"}');
    expect(text).toContain('request body: {"theme":"dark"}');
    expect(renderEvent(ok)).not.toContain("response body");
  });
  it("adds headers and every body on request", () => {
    const text = renderEvent(ok, { bodies: "all", headers: true });
    expect(text).toContain('response body (application/json): {"id":1}');
    expect(text).toContain("response headers:");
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
  it("renders an overview with a link and guide", () => {
    const text = renderOverview(meta, events, transcript);
    expect(text).toContain("# Recording abc123def0");
    expect(text).toContain("/r/abc123def0");
    expect(text).toContain("## Timeline");
    expect(text).toContain("get_frames");
    expect(
      renderOverview({ ...meta, captureScope: "activeTab", sources: [{ id: "s", name: "Helium", kind: "chromium" }] }, events, null),
    ).toContain("Browser capture: Helium (chromium), the active tab only.");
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
  it("creates, appends, lists and survives a torn last line", async () => {
    const store = new RecordingStore(await tempHome());
    const m = await store.create({ startedAtMs: START });
    expect(m.status).toBe("recording");
    await store.appendEvents(m.id, sampleEvents(START).slice(0, 3));
    const { appendFile } = await import("node:fs/promises");
    await appendFile(store.file(m.id, "events.jsonl"), '{"kind":"cons');
    expect(await store.readRawEvents(m.id)).toHaveLength(3);
    expect((await store.list()).map((x) => x.id)).toEqual([m.id]);
    await expect(store.readMeta("zzzzzzzzzz")).rejects.toThrow(/not found/);
  });
});
