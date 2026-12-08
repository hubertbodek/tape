import type { CapturedEvent, NetworkEvent, StoredEvent, StreamLog, StreamMessage, StreamRecord } from "./types.ts";

// Caps for one SSE stream or WebSocket. apps/extension/page-hook.js uses the same numbers; the daemon
// enforces them again because the page hook runs inside pages and its input is untrusted.
/** Characters kept of one message's payload. */
export const STREAM_MESSAGE_CHARS = 8 * 1024;
/** Messages kept per connection; later ones are only counted. */
export const STREAM_MAX_MESSAGES = 500;
/** Payload characters kept per connection; later messages are only counted. */
export const STREAM_MAX_BYTES = 256 * 1024;
/** Lifecycle notes kept per connection (an EventSource that keeps failing reconnects every few seconds). */
export const STREAM_MAX_INFO = 50;

const keyOf = (e: { sourceId?: string; tabId?: number; requestId: string }) => `${e.sourceId ?? ""}|${e.tabId ?? ""}|${e.requestId}`;

interface Budget {
  messages: number;
  bytes: number;
  info: number;
}

/**
 * Keeps one connection's messages under the caps across every record it arrives in. One budget per
 * recording on the daemon side, and one in the reader for files written before the daemon enforced it.
 */
export class StreamBudget {
  private readonly used = new Map<string, Budget>();

  /** The messages of `record` that still fit; the rest are only counted by the record's totals. */
  take(record: Pick<StreamRecord, "sourceId" | "tabId" | "requestId">, messages: StreamMessage[]): StreamMessage[] {
    const key = keyOf(record);
    let b = this.used.get(key);
    if (!b) {
      if (this.used.size >= 10_000) return []; // a page opening endless connections
      b = { messages: 0, bytes: 0, info: 0 };
      this.used.set(key, b);
    }
    const kept: StreamMessage[] = [];
    for (const m of messages) {
      if (m.dir === "info") {
        if (b.info >= STREAM_MAX_INFO) continue;
        b.info++;
      } else {
        if (b.messages >= STREAM_MAX_MESSAGES || b.bytes + m.data.length > STREAM_MAX_BYTES) {
          b.messages = STREAM_MAX_MESSAGES; // once over, stay over: keep a prefix without gaps
          continue;
        }
        b.messages++;
        b.bytes += m.data.length;
      }
      kept.push(m);
    }
    return kept;
  }
}

/**
 * Folds stream records into the network event with the same requestId (same source and tab), so a
 * connection reads as one event whatever number of batches its messages came in. Records without
 * their network event are dropped. Old recordings have no records and come back unchanged.
 */
export function foldStreams(events: StoredEvent[]): CapturedEvent[] {
  const records = new Map<string, StreamRecord[]>();
  const out: CapturedEvent[] = [];
  for (const e of events) {
    if (e.kind === "stream") {
      const key = keyOf(e);
      const list = records.get(key);
      if (list) list.push(e);
      else records.set(key, [e]);
    } else out.push(e);
  }
  if (records.size === 0) return out;

  const budget = new StreamBudget();
  return out.map((e) => {
    if (e.kind !== "network") return e;
    const list = records.get(keyOf(e));
    if (!list) return e;
    records.delete(keyOf(e)); // one network event per connection takes its records
    return withStream(e, list, budget);
  });
}

function withStream(e: NetworkEvent, records: StreamRecord[], budget: StreamBudget): NetworkEvent {
  const next: NetworkEvent = { ...e };
  const log: StreamLog = { messages: [], total: 0, bytes: 0 };
  let counted = 0;
  for (const r of records) {
    const messages = budget.take(r, r.messages ?? []);
    log.messages.push(...messages);
    counted += (r.messages ?? []).filter((m) => m.dir !== "info").length;
    if (r.total !== undefined) log.total = Math.max(log.total, r.total);
    if (r.bytes !== undefined) log.bytes = Math.max(log.bytes, r.bytes);
    if (r.status !== undefined) next.status = r.status;
    if (r.error !== undefined) next.error = r.error;
    if (r.closed) {
      log.closedAt = r.closed.t;
      log.closeCode = r.closed.code;
      log.closeReason = r.closed.reason;
    }
  }
  log.messages.sort((a, b) => a.t - b.t);
  const kept = log.messages.filter((m) => m.dir !== "info").length;
  log.total = Math.max(log.total, counted);
  if (log.total > kept) log.dropped = log.total - kept;
  if (log.closedAt !== undefined) next.durationMs = Math.max(0, log.closedAt - e.t);
  next.stream = log;
  return next;
}

/** "12 messages, closed 1000" — what a connection did, for one-line summaries. */
export function describeStream(log: StreamLog): string {
  const parts = [`${log.total} message${log.total === 1 ? "" : "s"}`];
  if (log.dropped) parts.push(`${log.dropped} over the capture limit`);
  if (log.closedAt === undefined) parts.push("open at stop");
  else if (log.closeCode !== undefined) parts.push(`closed ${log.closeCode}${log.closeReason ? ` ${log.closeReason}` : ""}`);
  else parts.push("closed");
  return parts.join(", ");
}
