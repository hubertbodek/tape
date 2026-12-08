import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backgroundRequests } from "../src/core/background.ts";
import { clock } from "../src/core/format.ts";
import { filterEvents, isFailure } from "../src/core/query.ts";
import { indexEvents } from "../src/core/store.ts";
import { buildTimeline, renderOverview } from "../src/core/timeline.ts";
import type { CapturedEvent, NetworkEvent, RecordingMeta, TranscriptSegment } from "../src/core/types.ts";

const START = 1_800_000_000_000;
const meta: RecordingMeta = {
  id: "abc123def0",
  createdAt: new Date(START).toISOString(),
  startedAtMs: START,
  durationMs: 60_000,
  status: "ready",
};

const SITE = "https://app.test";
let nextId = 0;
const get = (ms: number, path: string, over: Partial<NetworkEvent> = {}): CapturedEvent => ({
  kind: "network",
  t: START + ms,
  requestId: `r${nextId++}`,
  method: "GET",
  url: path.includes("://") ? path : SITE + path,
  resourceType: "fetch",
  status: 200,
  durationMs: 20,
  ...over,
});
const click = (ms: number): CapturedEvent => ({ kind: "click", t: START + ms, selector: "button#more", text: "More", tag: "button" });
const typing = (ms: number): CapturedEvent => ({ kind: "input", t: START + ms, selector: "input[name=q]", value: "tape", tag: "input" });
const navigation = (ms: number, path: string): CapturedEvent => ({
  kind: "navigation",
  t: START + ms,
  url: SITE + path,
  transition: "link",
});

/** The paths of the requests the timeline would fold. */
const folded = (raw: CapturedEvent[]) => backgroundRequests(indexEvents(raw, meta)).map((e) => e.url.replace(SITE, ""));

describe("backgroundRequests", () => {
  it("folds successful reads that no click or typing came before", () => {
    expect(folded([get(1000, "/api/poll"), get(6000, "/api/poll"), get(7000, "/api/flags", { method: "HEAD" })])).toEqual([
      "/api/poll",
      "/api/poll",
      "/api/flags",
    ]);
  });

  it("keeps a GET that starts within 1.5 s after a click, and folds the next one", () => {
    expect(folded([click(1000), get(1004, "/api/items"), get(2500, "/api/items/1"), get(2501, "/api/poll")])).toEqual(["/api/poll"]);
  });

  it("keeps a GET that starts within 1.5 s after typing", () => {
    expect(folded([get(500, "/api/poll"), typing(1000), get(1400, "/api/search?q=tape"), get(9000, "/api/poll")])).toEqual([
      "/api/poll",
      "/api/poll",
    ]);
  });

  it("folds the reads around a navigation the click caused, whichever side of it they start on", () => {
    const raw = [
      click(1000),
      get(1010, "/pulls/40/data/labels"),
      navigation(1050, "/pulls/40"),
      get(1100, "/pulls/40/data/checks"),
      click(5000),
      get(5005, "/pulls/40/data/diff_lines"),
    ];
    expect(folded(raw)).toEqual(["/pulls/40/data/labels", "/pulls/40/data/checks"]);
  });

  it("leaves a click's answer alone when the navigation comes later than 1.5 s", () => {
    expect(folded([click(1000), get(1010, "/api/items"), navigation(4000, "/pulls"), get(4100, "/pulls/data")])).toEqual(["/pulls/data"]);
  });

  it("never folds a failure, a pending request, a mutation or a stream", () => {
    const raw = [
      get(1000, "/api/a", { status: 500 }),
      get(1100, "/api/b", { status: 0 }),
      get(1200, "/api/c", { status: undefined, error: "Failed to fetch" }),
      get(1300, "/api/d", { status: undefined }),
      get(1400, "/api/e", { method: "POST" }),
      get(1500, "/api/f", { method: "PUT" }),
      get(1600, "/api/g", { method: "PATCH" }),
      get(1700, "/api/h", { method: "DELETE", status: 204 }),
      get(1800, "wss://app.test/live", { resourceType: "websocket", status: 101 }),
      get(1900, "/api/events", { resourceType: "eventsource" }),
      get(2000, "/api/chat", { mimeType: "text/event-stream; charset=utf-8" }),
    ];
    expect(folded(raw)).toEqual([]);
  });

  it("keeps the document of a page the recording navigated to, and folds an embedded frame's", () => {
    const raw = [
      get(1000, "/pulls", { resourceType: "document" }),
      navigation(1300, "/pulls#top"),
      get(1400, "https://embed.test/widget.html", { resourceType: "document" }),
    ];
    expect(folded(raw)).toEqual(["https://embed.test/widget.html"]);
  });

  it("leaves out assets, which the timeline never listed", () => {
    expect(folded([get(1000, "/logo.png", { resourceType: "image" }), get(1100, "/app.js", { resourceType: "script" })])).toEqual([]);
  });
});

describe("timeline with background requests", () => {
  const raw = [
    get(500, "/api/poll"),
    click(1000),
    get(1004, "/api/items"),
    get(1200, "/api/items"),
    get(5500, "/api/poll"),
    get(5600, "https://cdn.test/flags.json", { method: "HEAD" }),
    get(5700, "/api/save", { method: "POST", status: 500 }),
  ];
  const events = indexEvents(raw, meta);

  it("counts them in one last line and still collapses the repeats it lists", () => {
    const lines = buildTimeline(meta, events, null);
    expect(lines.at(-1)).toBe("+ 3 successful GET/HEAD requests to 2 hosts (get_network to list them)");
    expect(lines.at(-2)).toBe("[1:00] Recording stopped");
    expect(lines.filter((l) => l.includes("/api/poll") || l.includes("flags.json"))).toEqual([]);
    expect(lines.filter((l) => l.includes("/api/items"))).toEqual([
      "[0:01 #2] GET https://app.test/api/items → 200 (fetch, 20 ms) (×2, last [0:01 #3])",
    ]);
    expect(lines.some((l) => l.includes("POST https://app.test/api/save → 500"))).toBe(true);
  });

  it("uses the singular for one request, and adds no line when nothing was folded", () => {
    expect(buildTimeline(meta, indexEvents([get(500, "/api/poll")], meta), null).at(-1)).toBe(
      "+ 1 successful GET request to 1 host (get_network to list them)",
    );
    expect(buildTimeline(meta, indexEvents([click(1000), get(1004, "/api/items")], meta), null).at(-1)).toBe("[1:00] Recording stopped");
  });

  it("still lists every request of a focused moment", () => {
    const focused = renderOverview(meta, events, null, { atMs: 5500 });
    const moment = focused.slice(focused.indexOf("## Focused moment"), focused.indexOf("## Timeline"));
    expect(moment).toContain("GET https://app.test/api/poll → 200");
    expect(moment).toContain("HEAD https://cdn.test/flags.json → 200");
  });
});

describe("a busy single-page app (fixtures/github-pr-triage.json)", async () => {
  const fixture = JSON.parse(await readFile(join(import.meta.dirname, "fixtures", "github-pr-triage.json"), "utf8")) as {
    durationMs: number;
    events: CapturedEvent[];
    transcript: TranscriptSegment[];
  };
  const fixtureMeta: RecordingMeta = { ...meta, number: 12, title: "Triage open pull requests", durationMs: fixture.durationMs };
  const events = indexEvents(
    fixture.events.map((e) => ({ ...e, t: START + e.t })),
    fixtureMeta,
  );
  const overview = renderOverview(fixtureMeta, events, fixture.transcript);
  const lines = overview.split("\n");
  const hasLine = (e: { ms: number; index: number }) => lines.some((l) => l.startsWith(`[${clock(e.ms)} #${e.index}] `));

  /** What renderOverview returned for this fixture before requests were folded (main at cfbd8c6). */
  const BEFORE_CHARS = 22_071;

  it("reads at least 40% shorter", () => {
    expect(overview.length).toBeLessThanOrEqual(BEFORE_CHARS * 0.6);
    expect(lines).toContain("+ 101 successful GET requests to 3 hosts (get_network to list them)");
  });

  it("keeps every failure, mutation, navigation and WebSocket line", () => {
    const failures = events.filter((e) => e.kind === "network" && isFailure(e));
    const mutations = events.filter((e) => e.kind === "network" && e.method !== "GET");
    const navigations = events.filter((e) => e.kind === "navigation");
    const sockets = events.filter((e) => e.kind === "network" && e.resourceType === "websocket");
    expect([failures.length, mutations.length, navigations.length, sockets.length]).toEqual([2, 1, 14, 1]);
    expect([...failures, ...mutations, ...navigations, ...sockets].filter((e) => !hasLine(e))).toEqual([]);
    expect(overview).toContain("GET https://github.com/example-org/tape/pulls → 200 HTTP/1.1 200 (document, 765 ms)");
  });

  it("keeps the GET a click on a button caused", () => {
    const expand = events.find((e) => e.kind === "network" && e.url.includes("/page_data/diff_entry_lines"))!;
    expect(hasLine(expand)).toBe(true);
  });

  it("leaves every folded request to get_network", () => {
    const listed = new Set(filterEvents(events, { types: ["network"] }));
    const background = backgroundRequests(events);
    expect(background).toHaveLength(101);
    expect(background.filter((e) => !listed.has(e))).toEqual([]);
  });
});
