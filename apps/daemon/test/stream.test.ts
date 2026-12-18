import { describe, expect, it } from "vitest";
import { filterEvents, renderEvent, summarize } from "../src/core/query.ts";
import { indexEvents, RecordingStore } from "../src/core/store.ts";
import { foldStreams, STREAM_MAX_BYTES, STREAM_MAX_MESSAGES, STREAM_MESSAGE_CHARS, StreamBudget } from "../src/core/stream.ts";
import { buildTimeline } from "../src/core/timeline.ts";
import type { NetworkEvent, RecordingMeta, StoredEvent, StreamMessage } from "../src/core/types.ts";
import { sanitizeEvents } from "../src/daemon/sanitize.ts";
import { tempHome } from "./helpers.ts";

const START = 1_800_000_000_000;
const meta: RecordingMeta = {
  id: "abc123def0",
  createdAt: "2026-12-05T10:00:00.000Z",
  startedAtMs: START,
  durationMs: 60_000,
  status: "ready",
};

const ws = (t: number, extra: Partial<NetworkEvent> = {}): NetworkEvent => ({
  kind: "network",
  t,
  tabId: 1,
  requestId: "s1-1",
  method: "GET",
  url: "wss://chat.example/socket",
  resourceType: "websocket",
  ...extra,
});
const msg = (t: number, dir: StreamMessage["dir"], data: string, extra: Partial<StreamMessage> = {}): StreamMessage => ({
  t,
  dir,
  data,
  ...extra,
});

/** A WebSocket opened at 1 s with frames at 1.2 s, 1.5 s and 20 s, closed at 21 s. */
function socketEvents(): StoredEvent[] {
  return [
    { kind: "console", t: START + 500, level: "log", message: "before" },
    ws(START + 1000),
    {
      kind: "stream",
      t: START + 1300,
      tabId: 1,
      requestId: "s1-1",
      status: 101,
      total: 2,
      bytes: 30,
      messages: [
        msg(START + 1100, "info", "", { event: "open" }),
        msg(START + 1200, "out", '{"op":"hello"}'),
        msg(START + 1500, "in", '{"op":"welcome"}'),
      ],
    },
    { kind: "console", t: START + 2000, level: "error", message: "after" },
    {
      kind: "stream",
      t: START + 21_000,
      tabId: 1,
      requestId: "s1-1",
      total: 3,
      bytes: 45,
      messages: [msg(START + 20_000, "in", '{"op":"bye"}'), msg(START + 21_000, "info", "1000 done", { event: "close" })],
      closed: { t: START + 21_000, code: 1000, reason: "done" },
    },
  ];
}

describe("stream records", () => {
  it("fold into their connection's network event, which keeps one index", () => {
    const events = indexEvents(socketEvents(), meta);
    expect(events.map((e) => e.kind)).toEqual(["console", "network", "console"]);
    const conn = events[1]!;
    expect(conn).toMatchObject({ index: 1, ms: 1000, status: 101, durationMs: 20_000 });
    if (conn.kind !== "network") throw new Error("not network");
    expect(conn.stream).toMatchObject({ total: 3, bytes: 45, closedAt: START + 21_000, closeCode: 1000, closeReason: "done" });
    expect(conn.stream!.messages.map((m) => m.dir)).toEqual(["info", "out", "in", "in", "info"]);
    expect(conn.stream!.dropped).toBeUndefined();
  });

  it("leave recordings without them as they were, and drop records whose connection is missing", () => {
    const plain: StoredEvent[] = [
      ws(START + 1000, { requestId: "other" }),
      { kind: "stream", t: START + 1200, tabId: 1, requestId: "lost", total: 1 },
    ];
    const folded = foldStreams(plain);
    expect(folded).toEqual([plain[0]]);
    expect("stream" in folded[0]!).toBe(false);
  });

  it("do not join a connection from another tab with the same requestId", () => {
    const events = foldStreams([ws(START, { tabId: 2 }), { kind: "stream", t: START + 10, tabId: 1, requestId: "s1-1", total: 4 }]);
    expect((events[0] as NetworkEvent).stream).toBeUndefined();
  });

  it("count messages past the caps as dropped", () => {
    const events = indexEvents(
      [
        ws(START),
        { kind: "stream", t: START + 10, tabId: 1, requestId: "s1-1", total: 900, bytes: 9000, messages: [msg(START + 5, "in", "a")] },
      ],
      meta,
    );
    const conn = events[0] as NetworkEvent;
    expect(conn.stream).toMatchObject({ total: 900, dropped: 899 });
    expect(summarize(events[0]!)).toBe(
      "GET wss://chat.example/socket → pending (websocket, 900 messages, 899 over the capture limit, open at stop)",
    );
  });
});

describe("StreamBudget", () => {
  it("keeps a prefix of each connection under the message and byte caps, across batches", () => {
    const budget = new StreamBudget();
    const conn = { requestId: "s1", tabId: 1 };
    const many = Array.from({ length: STREAM_MAX_MESSAGES + 20 }, (_, i) => msg(i, "in", "x"));
    expect(budget.take(conn, many.slice(0, 300))).toHaveLength(300);
    expect(budget.take(conn, many.slice(300))).toHaveLength(STREAM_MAX_MESSAGES - 300);
    // Lifecycle notes have their own allowance, so a closed connection still says so.
    expect(budget.take(conn, [msg(1, "info", "", { event: "close" })])).toHaveLength(1);
    // Another connection has its own budget.
    expect(budget.take({ requestId: "s2", tabId: 1 }, [msg(1, "in", "y")])).toHaveLength(1);

    const big = new StreamBudget();
    const chunk = "z".repeat(STREAM_MESSAGE_CHARS);
    const kept = big.take(
      conn,
      Array.from({ length: 40 }, (_, i) => msg(i, "in", chunk)),
    );
    expect(kept).toHaveLength(Math.floor(STREAM_MAX_BYTES / STREAM_MESSAGE_CHARS));
    // Once over, a small message does not slip into the gap: the kept messages stay a prefix.
    expect(big.take(conn, [msg(99, "in", "small")])).toHaveLength(0);
  });
});

describe("sanitizeEvents with stream records", () => {
  it("keeps known fields, cuts payloads, and enforces the caps across batches", () => {
    const budget = new StreamBudget();
    const [rec] = sanitizeEvents(
      [
        {
          kind: "stream",
          t: 10,
          tabId: 1,
          requestId: "s1",
          pageUrl: "https://chat.example/",
          total: 3,
          bytes: 99_999,
          status: 101,
          evil: true,
          closed: { t: 12, code: 1006, reason: "gone", extra: 1 },
          messages: [
            { t: 10, dir: "in", data: "y".repeat(STREAM_MESSAGE_CHARS + 50) },
            { t: 11, dir: "sideways", data: "nope" },
            { t: 11, dir: "out", data: { op: "ping" }, event: "e".repeat(500) },
          ],
        },
      ],
      "src1",
      budget,
    );
    expect(rec).toMatchObject({
      kind: "stream",
      requestId: "s1",
      sourceId: "src1",
      tabId: 1,
      status: 101,
      closed: { t: 12, code: 1006, reason: "gone" },
    });
    expect("evil" in rec!).toBe(false);
    expect("pageUrl" in rec! && rec.pageUrl).toBeFalsy();
    const messages = rec!.kind === "stream" ? rec!.messages! : [];
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ dir: "in", truncated: true });
    expect(messages[0]!.data).toHaveLength(STREAM_MESSAGE_CHARS);
    expect(messages[1]).toMatchObject({ dir: "out", data: '{"op":"ping"}' });
    expect(messages[1]!.event).toHaveLength(100);

    const flood = Array.from({ length: 400 }, (_, i) => ({ t: i, dir: "in", data: "x" }));
    const a = sanitizeEvents([{ kind: "stream", t: 20, tabId: 1, requestId: "s1", messages: flood }], "src1", budget)[0]!;
    const b = sanitizeEvents([{ kind: "stream", t: 21, tabId: 1, requestId: "s1", messages: flood }], "src1", budget)[0]!;
    const kept = (r: StoredEvent) => (r.kind === "stream" ? (r.messages?.length ?? 0) : 0);
    expect(kept(a) + kept(b)).toBe(STREAM_MAX_MESSAGES - 2);
  });

  it("drops a stream record without a requestId", () => {
    expect(sanitizeEvents([{ kind: "stream", t: 1, messages: [] }])).toEqual([]);
  });
});

describe("reading streams", () => {
  const events = indexEvents(socketEvents(), meta);

  it("shows one timeline line per connection, not one per message", () => {
    const lines = buildTimeline(meta, events, null).filter((l) => l.includes("wss://"));
    expect(lines).toEqual(["[0:01 #1] GET wss://chat.example/socket → 101 (websocket, 20000 ms, 3 messages, closed 1000 done)"]);
  });

  it("lists messages with direction arrows when read by index", () => {
    const text = renderEvent(events[1]!, { bodies: "all" });
    expect(text).toContain("    messages (5 kept):");
    expect(text).toContain('      [0:01.200] ↑ {"op":"hello"}');
    expect(text).toContain('      [0:01.500] ↓ {"op":"welcome"}');
    expect(text).toContain("      [0:21.000] · close: 1000 done");
  });

  it("matches a time window by its messages and lists only those", () => {
    const inWindow = filterEvents(events, { types: ["network"], fromMs: 19_000, toMs: 20_500 });
    expect(inWindow.map((e) => e.index)).toEqual([1]);
    expect(filterEvents(events, { types: ["network"], fromMs: 5000, toMs: 10_000 })).toEqual([]);
    const text = renderEvent(inWindow[0]!, { fromMs: 19_000, toMs: 20_500 });
    expect(text).toContain("messages (1 of 5 kept, in this window)");
    expect(text).toContain('[0:20.000] ↓ {"op":"bye"}');
    expect(text).not.toContain("welcome");
    // Outside a window, a healthy connection's messages wait for an index or bodies: "all".
    expect(renderEvent(inWindow[0]!)).not.toContain("messages (");
  });

  it("writes stream records to events.jsonl and reads them back folded", async () => {
    const store = new RecordingStore(await tempHome());
    const m = await store.create({ startedAtMs: START });
    await store.appendEvents(m.id, socketEvents());
    expect((await store.readRawEvents(m.id)).filter((e) => e.kind === "stream")).toHaveLength(2);
    const read = await store.readEvents(m.id, { ...m, durationMs: 60_000 });
    expect(read.find((e) => e.kind === "network")).toMatchObject({ stream: { total: 3 } });
  });
});

describe("fallback duplicates", () => {
  it("drop chrome.webRequest's copy of a WebSocket the page hook reported", () => {
    const events = indexEvents(
      [
        ws(START + 1000, { error: "connection failed" }),
        ws(START + 1010, { requestId: "w77", url: "https://chat.example/socket", error: "net::ERR_CONNECTION_REFUSED" }),
      ],
      meta,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ requestId: "s1-1" });
  });
});
