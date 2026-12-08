// Local search across recordings (#92). Each recording becomes timestamped chunks (its title, then 20 s windows of
// voiceover, pages, clicks, console errors, failed requests and on-screen text) in a SQLite database next to the
// library, <TAPE_HOME>/index.db. FTS5 ranks keyword matches; when a local embedding model is installed, cosine
// similarity ranks meaning too, and reciprocal rank fusion mixes the two. The daemon writes the index; the MCP server
// only reads it. Recordings the index does not hold yet are scanned the old way, substring by substring.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Embedder } from "./embeddings.ts";
import { clock, oneLine } from "./format.ts";
import { mapLimit } from "./media.ts";
import { isFailure, summarize } from "./query.ts";
import { recordingRef, viewerPathFor } from "./refs.ts";
import type { RecordingStore } from "./store.ts";
import { cleanPageUrl } from "./title.ts";
import type { IndexedEvent, RecordingMeta, SearchMatch, SearchMode, SearchResponse, SearchResult, TranscriptSegment } from "./types.ts";

/** Bumped when chunking or the schema changes: the daemon then rebuilds the index from the recordings. */
export const INDEX_VERSION = 2;
export const WINDOW_MS = 20_000;
/** `atMs` of the title chunk: a title match points at the whole recording, not a moment. */
export const TITLE_AT = -1;
/** What an embedding model reads of a chunk; keyword search reads all of it. */
const MAX_EMBED_CHARS = 2000;
const RRF_K = 60;
const MAX_CANDIDATES = 1000;
const MAX_SEMANTIC = 50;
/** Below this cosine similarity a chunk is not about the query, whatever its rank. */
const MIN_SIMILARITY = 0.3;
/** How many unindexed recordings a search scans file by file. */
const MAX_SCAN = 200;

export const indexFile = (home: string): string => join(home, "index.db");
export const ocrFile = (dir: string): string => join(dir, "ocr.json");

export interface OcrEntry {
  ms: number;
  text: string;
}

export interface Chunk {
  atMs: number;
  /** One item per line. */
  text: string;
  /** When each line happened, so a result points at the line that matched, not at the window's start. */
  times: number[];
}

/**
 * The line an event adds to its window. Matches #79's privacy rule for local models: no request or response bodies,
 * no headers, no typed values, no query strings.
 */
function eventLine(e: IndexedEvent): string | null {
  switch (e.kind) {
    case "navigation":
      return `Page: ${cleanPageUrl(e.url)}`;
    case "tab":
      return `Page: ${e.title?.trim() ? `${oneLine(e.title, 120)} (${cleanPageUrl(e.url)})` : cleanPageUrl(e.url)}`;
    case "click":
      return e.text?.trim() ? `Clicked "${oneLine(e.text, 80)}"` : null;
    case "console":
      return e.level === "error" || e.level === "warn" ? `Console ${e.level}: ${oneLine(e.message, 300)}` : null;
    case "network":
      return isFailure(e) ? `Failed request: ${e.method} ${cleanPageUrl(e.url)} → ${e.status ?? e.error ?? "failed"}` : null;
    case "input":
      return null;
  }
}

/** A recording's chunks: the title, then one per 20 s window that has anything in it, at its first item's time. */
export function buildChunks(
  meta: Pick<RecordingMeta, "title">,
  transcript: TranscriptSegment[] | null,
  events: IndexedEvent[],
  ocr: OcrEntry[] | null,
): Chunk[] {
  const items: Array<{ ms: number; line: string }> = [];
  for (const seg of transcript ?? []) if (seg.text?.trim()) items.push({ ms: seg.startMs, line: oneLine(seg.text, 500) });
  for (const e of events) {
    const line = eventLine(e);
    if (line) items.push({ ms: e.ms, line });
  }
  for (const o of ocr ?? []) if (o.text?.trim()) items.push({ ms: o.ms, line: `On screen: ${oneLine(o.text, 500)}` });
  items.sort((a, b) => a.ms - b.ms);

  const windows = new Map<number, { lines: string[]; times: number[] }>();
  for (const { ms, line } of items) {
    const key = Math.floor(ms / WINDOW_MS);
    const w = windows.get(key) ?? { lines: [], times: [] };
    windows.set(key, w);
    if (w.lines.includes(line)) continue;
    w.lines.push(line);
    w.times.push(ms);
  }
  const chunks: Chunk[] = [];
  if (meta.title?.trim()) chunks.push({ atMs: TITLE_AT, text: oneLine(meta.title, 200), times: [TITLE_AT] });
  for (const w of windows.values()) chunks.push({ atMs: w.times[0]!, text: w.lines.join("\n"), times: w.times });
  return chunks;
}

/** Reads `<dir>/ocr.json` (#87) when it exists: `{ ms, text }` entries, or an object holding them under `entries`. */
export async function readOcr(dir: string): Promise<OcrEntry[] | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(ocrFile(dir), "utf8"));
  } catch {
    return null;
  }
  const list = Array.isArray(raw) ? raw : (raw as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(list)) return null;
  return list.filter(
    (e): e is OcrEntry => !!e && typeof e === "object" && Number.isFinite((e as OcrEntry).ms) && typeof (e as OcrEntry).text === "string",
  );
}

/** What a recording's chunks are made from; a change means the recording is indexed again. */
export async function contentSignature(meta: RecordingMeta, dir: string): Promise<string> {
  const stamp = (file: string) =>
    stat(file).then(
      (s) => `${s.size}:${s.mtimeMs}`,
      () => "",
    );
  const [ocr, transcript] = await Promise.all([stamp(ocrFile(dir)), stamp(join(dir, "transcript.json"))]);
  const parts = [INDEX_VERSION, meta.title ?? "", meta.transcript?.status ?? "", transcript, meta.endedAtMs ?? 0, ocr];
  return createHash("sha1").update(JSON.stringify(parts)).digest("hex");
}

export const textHash = (text: string): string => createHash("sha1").update(text).digest("hex");

/**
 * Lower case without diacritics, for keyword matching. FTS5's own folding misses letters Unicode does not decompose,
 * like the Polish ł, so a query for "platnosci" would not find "płatności".
 */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[łŁ]/g, "l").replace(/[øØ]/g, "o").replace(/[đĐ]/g, "d").toLowerCase();
}

const words = (text: string): string[] => fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The line of a chunk that shows why it matched: the one holding the whole query, else the most query words (the
 * first of equals), else the first line.
 */
function matchingLine(text: string, query: string): { line: string; index: number } {
  const terms = [...new Set(words(query))];
  const whole = fold(query).trim();
  const lines = text.split("\n");
  let index = 0;
  let best = 0;
  lines.forEach((line, i) => {
    const have = words(line);
    const score =
      terms.filter((t) => have.some((w) => (t.length >= 3 ? w.startsWith(t) : w === t))).length +
      (whole && fold(line).includes(whole) ? terms.length + 1 : 0);
    if (score > best) [index, best] = [i, score];
  });
  return { line: oneLine(lines[index] ?? "", 200), index };
}

/** SQLite says the file is damaged: the index is a cache, so it is built again. */
export const isCorrupt = (err: unknown): boolean =>
  /malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(String((err as Error)?.message));

/** The text an embedding model reads for a chunk. */
export const embedInput = (c: Pick<Chunk, "text">): string => c.text.slice(0, MAX_EMBED_CHARS);

type Sqlite = typeof import("node:sqlite");
let sqlite: Sqlite | null | undefined;

/** node:sqlite, or null where this Node has none. Its one-time "experimental" warning is dropped. */
async function loadSqlite(): Promise<Sqlite | null> {
  if (sqlite !== undefined) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(typeof warning === "string" ? warning : warning?.message).includes("SQLite")) return;
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = await import("node:sqlite");
  } catch {
    sqlite = null;
  } finally {
    process.emitWarning = emit;
  }
  return sqlite;
}

export interface IndexedChunk extends Chunk {
  hash: string;
  model: string | null;
  embedding: Float32Array | null;
}

export interface Hit {
  id: string;
  atMs?: number;
  snippet: string;
  match: Exclude<SearchMatch, "substring">;
}

const SCHEMA = `
  CREATE TABLE recordings (id TEXT PRIMARY KEY, signature TEXT NOT NULL, model TEXT);
  CREATE TABLE chunks (
    id INTEGER PRIMARY KEY,
    recording_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    text TEXT NOT NULL,
    times TEXT NOT NULL,
    hash TEXT NOT NULL,
    model TEXT,
    embedding BLOB
  );
  CREATE INDEX chunks_recording ON chunks (recording_id);
  CREATE VIRTUAL TABLE chunks_fts USING fts5 (text, tokenize = 'unicode61 remove_diacritics 2');
  -- A deleted chunk's words leave FTS5's own segments at once, not at the next merge.
  INSERT INTO chunks_fts (chunks_fts, rank) VALUES ('secure-delete', 1);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
`;

const toBlob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Uint8Array) => new Float32Array(Uint8Array.from(b).buffer);

/** FTS5 query: every word, a prefix match from three letters, any of them. Quoting keeps FTS5 syntax out. */
export function ftsQuery(query: string): string | null {
  const terms = words(query);
  if (!terms.length) return null;
  return [...new Set(terms)]
    .slice(0, 16)
    .map((w) => (w.length >= 3 ? `"${w}"*` : `"${w}"`))
    .join(" OR ");
}

export class SearchIndex {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * The index in `home`. The daemon opens it with `create` and rebuilds it when INDEX_VERSION changed; a reader
   * (the MCP server) gets null when there is none, an old one, or no SQLite with FTS5 in this Node.
   */
  static async open(
    home: string,
    { create = false, reset = false }: { create?: boolean; reset?: boolean } = {},
  ): Promise<SearchIndex | null> {
    const file = indexFile(home);
    if (!create && !existsSync(file)) return null;
    const mod = await loadSqlite();
    if (!mod) return null;
    if (reset) await Promise.all(["", "-wal", "-shm"].map((suffix) => rm(file + suffix, { force: true })));
    const index = SearchIndex.openWith(mod, file, create);
    if (index !== "corrupt") return index;
    if (!create) return null;
    // The index is a cache of the recordings: one that does not open (torn by a crash, a full disk) is built again.
    await Promise.all(["", "-wal", "-shm"].map((suffix) => rm(file + suffix, { force: true })));
    const fresh = SearchIndex.openWith(mod, file, create);
    return fresh === "corrupt" ? null : fresh;
  }

  private static openWith(mod: Sqlite, file: string, create: boolean): SearchIndex | null | "corrupt" {
    let db: DatabaseSync | null = null;
    try {
      db = new mod.DatabaseSync(file);
      db.exec("PRAGMA busy_timeout = 3000");
      // A deleted recording's text is overwritten, not left in free pages.
      db.exec("PRAGMA secure_delete = ON");
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version !== INDEX_VERSION) {
        if (!create) {
          db.close();
          return null;
        }
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("BEGIN");
        db.exec(
          "DROP TABLE IF EXISTS recordings; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS settings;",
        );
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
        db.exec("COMMIT");
      }
      return new SearchIndex(db);
    } catch {
      try {
        db?.close();
      } catch {
        // already closed
      }
      return "corrupt";
    }
  }

  /** Each indexed recording's content signature and the model all its chunks are embedded with (null: not all are). */
  state(): Map<string, { signature: string; model: string | null }> {
    const rows = this.db.prepare("SELECT id, signature, model FROM recordings").all() as Array<{
      id: string;
      signature: string;
      model: string | null;
    }>;
    return new Map(rows.map((r) => [r.id, { signature: r.signature, model: r.model }]));
  }

  /** The embeddings a recording already has, by chunk text hash, so unchanged chunks are not embedded again. */
  embeddings(id: string): Map<string, { model: string; embedding: Float32Array }> {
    const rows = this.db
      .prepare("SELECT hash, model, embedding FROM chunks WHERE recording_id = ? AND embedding IS NOT NULL")
      .all(id) as Array<{ hash: string; model: string; embedding: Uint8Array }>;
    return new Map(rows.map((r) => [r.hash, { model: r.model, embedding: fromBlob(r.embedding) }]));
  }

  /** Replaces a recording's chunks in one transaction. `model` is set when every chunk is embedded with it. */
  replace(id: string, signature: string, chunks: IndexedChunk[], model: string | null): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.deleteRows(id);
      const insert = this.db.prepare(
        "INSERT INTO chunks (recording_id, at_ms, text, times, hash, model, embedding) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const fts = this.db.prepare("INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)");
      for (const c of chunks) {
        const { lastInsertRowid } = insert.run(
          id,
          c.atMs,
          c.text,
          JSON.stringify(c.times),
          c.hash,
          c.embedding ? c.model : null,
          c.embedding ? toBlob(c.embedding) : null,
        );
        fts.run(lastInsertRowid, fold(c.text));
      }
      this.db.prepare("INSERT INTO recordings (id, signature, model) VALUES (?, ?, ?)").run(id, signature, model);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Drops a recording; false while a reader kept its old pages in the write-ahead log (see `checkpoint`). */
  remove(id: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.deleteRows(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.checkpoint();
  }

  /**
   * Moves pages out of the write-ahead log and empties it, so deleted text leaves the disk. Without waiting: while the
   * MCP server reads, it would stall the daemon. False when a reader held the log; the caller tries again later.
   */
  checkpoint(): boolean {
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      const row = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
      return !row?.busy;
    } catch (err) {
      if (isCorrupt(err)) throw err;
      return false;
    } finally {
      this.db.exec("PRAGMA busy_timeout = 3000");
    }
  }

  private deleteRows(id: string): void {
    this.db.prepare("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE recording_id = ?)").run(id);
    this.db.prepare("DELETE FROM chunks WHERE recording_id = ?").run(id);
    this.db.prepare("DELETE FROM recordings WHERE id = ?").run(id);
  }

  /** The embedding model queries are embedded with: the one the daemon indexes with now. */
  model(): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'model'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  setModel(model: string): void {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES ('model', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(model);
  }

  /**
   * Recordings ranked for `query`, each at its best chunk. Keyword ranks come from FTS5's bm25; with `vector` (the
   * query embedded with `model`), similarity ranks join them through reciprocal rank fusion.
   */
  search(query: string, { vector = null, model = null }: { vector?: Float32Array | null; model?: string | null } = {}): Hit[] {
    type Scored = {
      id: string;
      atMs: number;
      text: string;
      times: string;
      score: number;
      keyword: boolean;
      semantic: boolean;
    };
    const scored = new Map<number, Scored>();
    const fts = ftsQuery(query);
    // One read snapshot for both queries: the daemon may replace chunks (and reuse their row ids) in between.
    this.db.exec("BEGIN");
    try {
      type Row = { cid: number; id: string; atMs: number; text: string; times: string };
      let rows: Row[] = [];
      if (fts) {
        rows = this.db
          .prepare(
            `SELECT c.id AS cid, c.recording_id AS id, c.at_ms AS atMs, c.text AS text, c.times AS times
           FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
           WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ${MAX_CANDIDATES}`,
          )
          .all(fts) as Row[];
      }
      // Then text inside words ("space" in "workspace") and text with no words ("=>"), which FTS5 misses, as #73's
      // search found them.
      // SQLite reads a pattern up to its first NUL: without them, "\0=" cannot turn into "%".
      const whole = fold(query).replace(/\0/g, "").trim();
      const inside =
        whole.length >= 2
          ? (this.db
              .prepare(
                `SELECT c.id AS cid, c.recording_id AS id, c.at_ms AS atMs, c.text AS text, c.times AS times
                 FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
                 WHERE chunks_fts.text LIKE ? ESCAPE '\\' ORDER BY c.id DESC LIMIT ${MAX_CANDIDATES}`,
              )
              .all(`%${whole.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`) as Row[])
          : [];
      const ranked = new Set(rows.map((r) => r.cid));
      [...rows, ...inside.filter((r) => !ranked.has(r.cid))].forEach((r, rank) =>
        scored.set(r.cid, {
          id: r.id,
          atMs: r.atMs,
          text: r.text,
          times: r.times,
          score: 1 / (RRF_K + rank + 1),
          keyword: true,
          semantic: false,
        }),
      );
      if (vector && model) {
        const rows = this.db
          .prepare(
            "SELECT id AS cid, recording_id AS id, at_ms AS atMs, text, times, embedding FROM chunks WHERE model = ? AND embedding IS NOT NULL",
          )
          .all(model) as Array<{
          cid: number;
          id: string;
          atMs: number;
          text: string;
          times: string;
          embedding: Uint8Array;
        }>;
        const sims: Array<{ row: (typeof rows)[number]; sim: number }> = [];
        for (const row of rows) {
          const v = fromBlob(row.embedding);
          if (v.length !== vector.length) continue;
          let dot = 0;
          for (let i = 0; i < v.length; i++) dot += v[i]! * vector[i]!;
          if (dot >= MIN_SIMILARITY) sims.push({ row, sim: dot });
        }
        sims.sort((a, b) => b.sim - a.sim);
        sims.slice(0, MAX_SEMANTIC).forEach(({ row }, rank) => {
          const add = 1 / (RRF_K + rank + 1);
          const prev = scored.get(row.cid);
          if (prev) {
            prev.score += add;
            prev.semantic = true;
          } else
            scored.set(row.cid, {
              id: row.id,
              atMs: row.atMs,
              text: row.text,
              times: row.times,
              score: add,
              keyword: false,
              semantic: true,
            });
        });
      }
    } finally {
      this.db.exec("COMMIT");
    }

    const best = new Map<string, Scored>();
    for (const c of scored.values()) {
      const prev = best.get(c.id);
      if (!prev || c.score > prev.score) best.set(c.id, c);
    }
    return [...best.values()]
      .sort((a, b) => b.score - a.score)
      .map((c) => {
        const { line, index } = matchingLine(c.text, query);
        const atMs = (JSON.parse(c.times) as number[])[index] ?? c.atMs;
        return {
          id: c.id,
          ...(atMs !== TITLE_AT && { atMs }),
          snippet: line,
          match: c.keyword && c.semantic ? "both" : c.keyword ? "keyword" : "semantic",
        };
      });
  }

  close(): void {
    this.db.close();
  }
}

// ---- Substring scan: recordings the index does not hold (just processed, or no index at all) ----

function matchEvents(events: IndexedEvent[], needle: string): { atMs: number; snippet: string } | null {
  for (const e of events) {
    const fields: Array<string | undefined> =
      e.kind === "network"
        ? [e.url, e.method, e.status !== undefined ? String(e.status) : undefined, e.error, e.requestBody, e.responseBody]
        : e.kind === "console"
          ? [e.message, e.stack]
          : e.kind === "click"
            ? [e.text, e.selector, e.pageUrl]
            : e.kind === "input"
              ? [e.value, e.selector, e.pageUrl]
              : e.kind === "tab"
                ? [e.title, e.url]
                : [e.url];
    if (fields.some((f) => f && f.toLowerCase().includes(needle))) {
      return {
        atMs: e.ms,
        snippet: `[${clock(e.ms)} #${e.index}] ${oneLine(summarize(e), 120)}`,
      };
    }
  }
  return null;
}

/** Lazy tiered search: title (in-memory) -> transcript (small file) -> events (only if neither matched). */
export async function findRecordingMatch(
  store: RecordingStore,
  meta: RecordingMeta,
  needle: string,
): Promise<{ atMs?: number; snippet: string } | null> {
  if (typeof meta.title === "string" && meta.title.toLowerCase().includes(needle)) {
    return { snippet: `title: ${oneLine(meta.title, 120)}` };
  }
  const transcript = await store.readTranscript(meta.id);
  for (const seg of transcript ?? []) {
    if (seg.text.toLowerCase().includes(needle))
      return {
        atMs: seg.startMs,
        snippet: `[${clock(seg.startMs)}] Voiceover: "${oneLine(seg.text, 120)}"`,
      };
  }
  return matchEvents(await store.readEvents(meta.id, meta), needle);
}

/**
 * A substring match over the text the index would hold (so the same privacy rule applies: no typed values, bodies or
 * headers), for a recording the index does not hold yet. Unlike #73's `findRecordingMatch` behind list_recordings.
 */
async function scanRecording(
  store: RecordingStore,
  meta: RecordingMeta,
  needle: string,
): Promise<{ atMs?: number; snippet: string } | null> {
  const dir = store.dir(meta.id);
  const [transcript, events, ocr] = await Promise.all([store.readTranscript(meta.id), store.readEvents(meta.id, meta), readOcr(dir)]);
  const want = fold(needle);
  for (const chunk of buildChunks(meta, transcript, events, ocr)) {
    const lines = chunk.text.split("\n");
    const i = lines.findIndex((line) => fold(line).includes(want));
    if (i === -1) continue;
    const atMs = chunk.times[i]!;
    return { ...(atMs !== TITLE_AT && { atMs }), snippet: oneLine(lines[i]!, 200) };
  }
  return null;
}

function toResult(meta: RecordingMeta, atMs: number | undefined, snippet: string, match: SearchMatch): SearchResult {
  return {
    id: meta.id,
    ...(meta.number !== undefined && { number: meta.number }),
    ...(meta.title && { title: meta.title }),
    createdAt: meta.createdAt,
    ...(atMs !== undefined && { atMs }),
    ref: recordingRef(meta, atMs !== undefined ? { atMs } : { slug: true }),
    viewerPath: viewerPathFor(meta.id, { atMs }),
    snippet,
    match,
  };
}

/**
 * Searches the library: the index when there is one (hybrid with `embedder`, keyword without), then a substring scan
 * of the recordings it does not hold yet. With no index at all this is #73's substring search.
 */
export async function searchRecordings(
  store: RecordingStore,
  query: string,
  opts: {
    index: SearchIndex | null;
    embedder: Embedder | null;
    limit?: number;
    /** The index failed (a damaged file): this search scans files instead. */
    onIndexError?: (err: unknown) => void;
  },
): Promise<SearchResponse & { scanned?: { searched: number; total: number } }> {
  const limit = opts.limit ?? 20;
  const metas = await store.list();
  const byId = new Map(metas.map((m) => [m.id, m]));
  let indexed: Map<string, unknown> = new Map();
  const results: SearchResult[] = [];
  let mode: SearchMode = "substring";
  let model: string | undefined;
  try {
    indexed = opts.index?.state() ?? new Map();
    if (opts.index && indexed.size > 0) {
      const indexModel = opts.index.model();
      let vector: Float32Array | null = null;
      if (opts.embedder && indexModel && opts.embedder.model === indexModel) {
        try {
          [vector = null] = await opts.embedder.embed([query], "query");
        } catch {
          vector = null; // Ollama stopped: keywords still work
        }
      }
      mode = vector ? "hybrid" : "keyword";
      if (vector) model = indexModel!;
      for (const hit of opts.index.search(query, { vector, model: indexModel })) {
        const meta = byId.get(hit.id);
        if (meta) results.push(toResult(meta, hit.atMs, hit.snippet, hit.match));
        if (results.length >= limit) break;
      }
    }
  } catch (err) {
    opts.onIndexError?.(err);
    indexed = new Map();
    results.length = 0;
    mode = "substring";
    model = undefined;
  }

  const found = new Set(results.map((r) => r.id));
  const unindexed = metas.filter((m) => !indexed.has(m.id) && !found.has(m.id) && m.status !== "recording");
  const needle = query.trim().toLowerCase();
  let scanned: { searched: number; total: number } | undefined;
  if (needle && results.length < limit && unindexed.length) {
    const pool = unindexed.slice(0, MAX_SCAN);
    if (unindexed.length > pool.length) scanned = { searched: pool.length, total: unindexed.length };
    const matches = await mapLimit(pool, 4, (m) => scanRecording(store, m, needle).catch(() => null));
    pool.forEach((m, i) => {
      const found = matches[i];
      if (found && results.length < limit) results.push(toResult(m, found.atMs, found.snippet, "substring"));
    });
  }
  return {
    mode,
    ...(model && { model }),
    results,
    ...(scanned && { scanned }),
  };
}
