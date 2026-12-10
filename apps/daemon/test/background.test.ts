import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { backgroundRequests } from "../src/core/background.ts";
import { clock } from "../src/core/format.ts";
import { isFailure } from "../src/core/query.ts";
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
/** Where the event happened: the browser tab, and for an action the page it was on. */
type Where = { tabId?: number; pageUrl?: string };
const click = (ms: number, where: Where = {}): CapturedEvent => ({
  kind: "click",
  t: START + ms,
  selector: "button#more",
  text: "More",
  tag: "button",
  ...where,
});
const typing = (ms: number, where: Where = {}): CapturedEvent => ({
  kind: "input",
  t: START + ms,
  selector: "input[name=q]",
  value: "bug",
  tag: "input",
  ...where,
});
const navigation = (ms: number, path: string, where: Where = {}): CapturedEvent => ({
  kind: "navigation",
  t: START + ms,
  url: SITE + path,
  transition: "link",
  ...where,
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

  it("folds a new page's reads on both sides of the navigation the click caused, and keeps the click's other read", () => {
    const raw = [
      click(1000, { pageUrl: `${SITE}/pulls` }),
      // Routers fetch the page's data before they change the URL.
      get(1010, "/pulls/40/data/labels"),
      get(1015, "/pulls/40?partial=1"),
      get(1020, "/api/validate"),
      navigation(1050, "/pulls/40"),
      get(1100, "/pulls/40/data/checks"),
      get(1150, "/api/me"),
      click(5000),
      get(5005, "/pulls/40/data/diff_lines"),
    ];
    expect(folded(raw)).toEqual(["/pulls/40/data/labels", "/pulls/40?partial=1", "/pulls/40/data/checks", "/api/me"]);
  });

  it("folds what sits under a page whose path ends in a slash, and lets the root claim only itself", () => {
    const docs = [click(1000, { pageUrl: `${SITE}/` }), get(1010, "/docs/intro.json"), navigation(1050, "/docs/")];
    expect(folded(docs)).toEqual(["/docs/intro.json"]);
    const home = [click(1000, { pageUrl: `${SITE}/pulls` }), get(1010, "/?_rsc=1"), get(1020, "/api/feed"), navigation(1050, "/")];
    expect(folded(home)).toEqual(["/?_rsc=1"]);
  });

  it("leaves a click's answer alone when the navigation comes later than 1.5 s", () => {
    const raw = [click(1000, { pageUrl: `${SITE}/` }), get(1010, "/pulls/data"), navigation(4000, "/pulls"), get(4100, "/pulls/data")];
    expect(folded(raw)).toEqual(["/pulls/data"]);
    expect(backgroundRequests(indexEvents(raw, meta)).map((e) => e.ms)).toEqual([4100]);
  });

  it("keeps the answer when the navigation only changes the query or the hash of the same page", () => {
    const search = [typing(1000, { pageUrl: `${SITE}/issues` }), navigation(1005, "/issues?q=bug"), get(1200, "/api/search?q=bug")];
    expect(folded(search)).toEqual([]);
    const anchor = [click(1000, { pageUrl: `${SITE}/issues/7` }), navigation(1005, "/issues/7#comments"), get(1200, "/api/comments")];
    expect(folded(anchor)).toEqual([]);
    // The tab's last navigation says which page an action is on; a click inside an embedded frame reports the frame's URL.
    const framed = [
      navigation(200, "/board"),
      click(1000, { pageUrl: "https://widget.test/frame" }),
      get(1010, "/board/cards?f=1"),
      navigation(1300, "/board?f=1"),
    ];
    expect(folded(framed)).toEqual([]);
  });

  it("keeps the reads when nothing says which page the action was on", () => {
    expect(folded([click(1000), get(1010, "/pulls/40/data/labels"), navigation(1050, "/pulls/40")])).toEqual([]);
    // A tab event with an empty URL (a tab the extension may not read) says nothing; the click's own page counts.
    const blank: CapturedEvent[] = [
      { kind: "tab", t: START + 10, url: "", initial: true },
      click(1000, { pageUrl: `${SITE}/board` }),
      navigation(1050, "/board?filter=open"),
      get(1100, "/api/cards?filter=open"),
    ];
    expect(folded(blank)).toEqual([]);
  });

  it("keeps each browser tab's actions and navigations to that tab", () => {
    const raw: CapturedEvent[] = [
      navigation(100, "/inbox", { tabId: 1 }),
      click(1000, { tabId: 1 }),
      get(1010, "/api/items", { tabId: 1 }),
      // Events the rule never reads may lack a tab id.
      { kind: "console", t: START + 1050, level: "log", message: "no tab id on this one" },
      get(1060, "/logo.png", { resourceType: "image" }),
      get(1100, "/api/poll", { tabId: 2 }),
      navigation(1200, "/other", { tabId: 2 }),
      get(1300, "/other/data", { tabId: 2 }),
    ];
    expect(folded(raw)).toEqual(["/api/poll", "/other/data"]);
    // A request without a tab id (an older recording): the whole recording reads as one tab.
    expect(folded([click(1000, { tabId: 1 }), get(1010, "/api/items")])).toEqual([]);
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
      // A fetch that read an event stream: its messages mark it, whatever its content type says.
      get(1950, "/api/completions", { stream: { messages: [], total: 3, bytes: 120 } }),
      get(2000, "/api/chat", { mimeType: "Text/Event-Stream; charset=utf-8" }),
    ];
    expect(folded(raw)).toEqual([]);
  });

  it("keeps the document of a page the recording shows, and folds an embedded frame's", () => {
    const raw: CapturedEvent[] = [
      // Loading when the recording started: its navigation was missed, the tab event names it.
      { kind: "tab", t: START + 10, url: `${SITE}/inbox?unread=1`, title: "Inbox", initial: true },
      get(20, "/inbox", { resourceType: "document" }),
      get(1000, "/pulls", { resourceType: "document" }),
      navigation(1300, "/pulls#top"),
      get(1400, "https://embed.test/widget.html", { resourceType: "document" }),
    ];
    expect(folded(raw)).toEqual(["https://embed.test/widget.html"]);
  });

  it("folds page-load reads after a reload on the same path, and _rsc prefetches on navigation", () => {
    const reload = [
      click(1000, { pageUrl: `${SITE}/ads/live` }),
      navigation(1100, "/ads/live", { transition: "reload" } as Partial<CapturedEvent>),
      get(1200, "/api/auth/session"),
      get(1250, "/api/sets"),
    ];
    expect(folded(reload)).toEqual(["/api/auth/session", "/api/sets"]);

    const rsc = [
      click(1000, { pageUrl: `${SITE}/composer` }),
      get(1010, "/notifications?_rsc=abc123"),
      get(1015, "/api/validate"),
      navigation(1050, "/recents"),
    ];
    expect(folded(rsc)).toEqual(["/notifications?_rsc=abc123"]);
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
    expect(focused).toContain("Origin: https://app.test");
    expect(moment).toContain("GET /api/poll → 200");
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
    // As the extension stores them: every event names its tab and its source.
    fixture.events.map((e) => ({ ...e, t: START + e.t, tabId: 7, sourceId: "chromium-1" })),
    fixtureMeta,
  );
  const overview = renderOverview(fixtureMeta, events, fixture.transcript);
  const lines = overview.split("\n");
  const hasLine = (e: { ms: number; index: number }) => lines.some((l) => l.startsWith(`[${clock(e.ms)} #${e.index}] `));

  it("reads at least 40% shorter than with every request listed", async () => {
    // The same fixture through the same renderer, with the folding switched off.
    vi.resetModules();
    vi.doMock("../src/core/background.ts", () => ({ backgroundRequests: () => [], backgroundSummary: () => "" }));
    let before: string;
    try {
      const unfolded = await import("../src/core/timeline.ts");
      before = unfolded.renderOverview(fixtureMeta, events, fixture.transcript);
    } finally {
      vi.doUnmock("../src/core/background.ts");
      vi.resetModules();
    }

    expect(before).toContain("/page_data/diffstat");
    expect(before).not.toContain("successful GET requests");
    expect(overview.length).toBeLessThanOrEqual(before.length * 0.6);
    expect(lines).toContain(`+ ${backgroundRequests(events).length} successful GET requests to 3 hosts (get_network to list them)`);
  });

  it("keeps every failure, mutation, distinct navigation and WebSocket line", () => {
    const failures = events.filter((e) => e.kind === "network" && isFailure(e));
    const mutations = events.filter((e) => e.kind === "network" && e.method !== "GET");
    const navigations = events.filter((e) => e.kind === "navigation");
    const distinctNavs = navigations.filter((n, i) => i === 0 || n.url !== navigations[i - 1]!.url || n.transition !== "history");
    const sockets = events.filter((e) => e.kind === "network" && e.resourceType === "websocket");
    expect([failures.length, mutations.length, navigations.length, sockets.length]).toEqual([2, 1, 14, 1]);
    expect([...failures, ...mutations, ...distinctNavs, ...sockets].filter((e) => !hasLine(e))).toEqual([]);
    expect(overview).toContain("Origin: https://github.com");
    expect(overview).toContain("GET /example-org/tape/pulls → 200 (document, 765 ms)");
  });

  it("keeps the GET a click on a button caused", () => {
    const expand = events.find((e) => e.kind === "network" && e.url.includes("/page_data/diff_entry_lines"))!;
    expect(hasLine(expand)).toBe(true);
  });
});
