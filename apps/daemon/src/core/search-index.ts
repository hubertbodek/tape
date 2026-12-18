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
import { ellipsize, oneLine } from "./format.ts";
import { mapLimit } from "./media.ts";
// Lower case without diacritics: FTS5's own folding misses letters Unicode does not decompose, like the Polish ł.
import { fold, foldWithOffsets } from "./search.ts";
import { isFailure } from "./query.ts";
import { recordingRef, viewerPathFor } from "./refs.ts";
import type { RecordingStore } from "./store.ts";
import { cleanPageUrl } from "./title.ts";
import type {
  HitSource,
  IndexedEvent,
  OcrFrame,
  RecordingKind,
  RecordingMeta,
  SearchHit,
  SearchMatch,
  SearchMode,
  SearchResponse,
  SearchResult,
  TranscriptSegment,
} from "./types.ts";

/** Bumped when chunking or the schema changes: the daemon then rebuilds the index from the recordings. */
export const INDEX_VERSION = 3;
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
/** How many matching lines a result lists per recording. */
export const MAX_HITS = 50;
/** How many unindexed recordings a search scans file by file. */
const MAX_SCAN = 200;

export const indexFile = (home: string): string => join(home, "index.db");
export const ocrFile = (dir: string): string => join(dir, "ocr.json");

/** Where one line of a chunk came from: what the Library shows beside a hit, and what its ref points at. */
export interface LineSource {
  /** ms into the recording; TITLE_AT for the title. */
  ms: number;
  source: HitSource;
  /** The event's index (`#N`) for a line that came from one event: never guessed from a time. */
  event?: number;
}

export interface Chunk {
  atMs: number;
  /** One item per line. */
  text: string;
  /** Where each line came from, so a hit points at the event or moment that holds it, not at the window's start. */
  lines: LineSource[];
}

/** What a line says before its text; dropped from snippets, where the hit's source says it. */
const LINE_PREFIX = /^(?:Page|Console error|Console warn|Failed request|On screen): /;

/**
 * What keyword search reads of a line: its text without the prefix, so "login screen" matches a line of screen text
 * only when it holds both words. Embeddings read the prefix too: it tells a model what the line is.
 */
export const bodyOf = (line: string): string => line.replace(LINE_PREFIX, "");
const keywordText = (text: string): string => text.split("\n").map(bodyOf).join("\n");

/**
 * The line an event adds to its window. Matches #79's privacy rule for local models: no request or response bodies,
 * no headers, no typed values, no query strings.
 */
function eventLine(e: IndexedEvent): { line: string; source: HitSource } | null {
  switch (e.kind) {
    case "navigation":
      return { line: `Page: ${cleanPageUrl(e.url)}`, source: "page" };
    case "tab":
      return {
        line: `Page: ${e.title?.trim() ? `${oneLine(e.title, 120)} (${cleanPageUrl(e.url)})` : cleanPageUrl(e.url)}`,
        source: "page",
      };
    case "click":
      return e.text?.trim() ? { line: `Clicked "${oneLine(e.text, 80)}"`, source: "click" } : null;
    case "console":
      return e.level === "error" || e.level === "warn"
        ? { line: `Console ${e.level}: ${oneLine(e.message, 300)}`, source: e.level === "error" ? "error" : "warning" }
        : null;
    case "network":
      return isFailure(e)
        ? {
            // One line, so the lines after it keep their sources; not cut, so an error code at its end stays searchable.
            line: `Failed request: ${e.method} ${cleanPageUrl(e.url)} → ${e.status ?? e.error ?? "failed"}`.replace(/\s+/g, " ").trim(),
            source: "request",
          }
        : null;
    default:
      return null;
  }
}

/**
 * A recording's chunks: the title, then one per 20 s window that has anything in it, at its first item's time. A
 * line repeated within a window is kept once, at its first time and event. Screen text goes in line by line, so a
 * line that stays on screen across keyframes counts once, at the keyframe it appeared.
 */
export function buildChunks(
  meta: Pick<RecordingMeta, "title">,
  transcript: TranscriptSegment[] | null,
  events: IndexedEvent[],
  ocr: ReadonlyArray<Pick<OcrFrame, "ms" | "text">> | null,
): Chunk[] {
  const items: Array<{ line: string } & LineSource> = [];
  for (const seg of transcript ?? []) if (seg.text?.trim()) items.push({ ms: seg.startMs, line: oneLine(seg.text, 500), source: "voice" });
  for (const e of events) {
    const found = eventLine(e);
    if (found) items.push({ ms: e.ms, ...found, event: e.index });
  }
  for (const frame of ocr ?? []) {
    for (const text of frame.text?.split("\n") ?? []) {
      if (text.trim()) items.push({ ms: frame.ms, line: `On screen: ${oneLine(text, 500)}`, source: "screen" });
    }
  }
  // Stable: items at one time keep their order (voice, events by index, screen).
  items.sort((a, b) => a.ms - b.ms);

  const windows = new Map<number, { lines: string[]; sources: LineSource[] }>();
  for (const { line, ...source } of items) {
    const key = Math.floor(source.ms / WINDOW_MS);
    const w = windows.get(key) ?? { lines: [], sources: [] };
    windows.set(key, w);
    if (w.lines.includes(line)) continue;
    w.lines.push(line);
    w.sources.push(source);
  }
  const chunks: Chunk[] = [];
  if (meta.title?.trim()) chunks.push({ atMs: TITLE_AT, text: oneLine(meta.title, 200), lines: [{ ms: TITLE_AT, source: "title" }] });
  for (const w of windows.values()) chunks.push({ atMs: w.sources[0]!.ms, text: w.lines.join("\n"), lines: w.sources });
  return chunks;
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

const words = (text: string): string[] => fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];

const holds = (have: string[], term: string) => have.some((w) => (term.length >= 3 ? w.startsWith(term) : w === term));

/**
 * The lines of a chunk that show why it matched: each line holding the whole query, or every word of it (`full`).
 * Without one, the line holding the most query words (the first of equals); without any, the first line (a match by
 * meaning only).
 */
export function matchingLines(text: string, query: string): { lines: number[]; full: boolean } {
  const terms = [...new Set(words(query))];
  const whole = fold(query).trim();
  const lines = text.split("\n").map(bodyOf);
  const full: number[] = [];
  let index = 0;
  let best = 0;
  lines.forEach((line, i) => {
    const have = words(line);
    const count = terms.filter((t) => holds(have, t)).length;
    if ((whole && fold(line).includes(whole)) || (terms.length > 0 && count === terms.length)) full.push(i);
    if (count > best) [index, best] = [i, count];
  });
  return full.length ? { lines: full, full: true } : { lines: [index], full: false };
}

/** A line as a snippet: without its prefix (the hit's source says it), and cut around the match when it is long. */
export function snippetOf(line: string, query: string, max = 200): string {
  const text = bodyOf(line).replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const { folded, from } = foldWithOffsets(text);
  const whole = fold(query).trim();
  let found = whole ? folded.indexOf(whole) : -1;
  for (const term of words(query)) if (found < 0) found = folded.indexOf(term);
  const at = found < 0 ? -1 : from[found]!;
  const start = at > max / 3 ? Math.min(at - Math.floor(max / 3), text.length - max + 1) : 0;
  return start > 0 ? `…${ellipsize(text.slice(start).trimStart(), max - 1)}` : ellipsize(text, max);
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

export interface FindOptions {
  vector?: Float32Array | null;
  model?: string | null;
  limit?: number;
  keep?: (id: string) => boolean;
}

/** One line that matched, with where it came from. */
export interface LineHit extends LineSource {
  snippet: string;
}

/** A recording that matched, with its matching lines: the best chunk's first, the title before all. */
export interface Hit {
  id: string;
  match: Exclude<SearchMatch, "substring">;
  hits: LineHit[];
  /** Every matching line, `hits` holds at most MAX_HITS of them. */
  totalHits: number;
}

const SCHEMA = `
  CREATE TABLE recordings (id TEXT PRIMARY KEY, signature TEXT NOT NULL, model TEXT);
  CREATE TABLE chunks (
    id INTEGER PRIMARY KEY,
    recording_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    text TEXT NOT NULL,
    lines TEXT NOT NULL,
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
   * (the MCP server) gets null when there is none, an old one, or no SQLite with FTS5 in this Node. Throws when a damaged
   * file cannot be removed (a directory in its place, a read-only home).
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
        "INSERT INTO chunks (recording_id, at_ms, text, lines, hash, model, embedding) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const fts = this.db.prepare("INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)");
      for (const c of chunks) {
        const { lastInsertRowid } = insert.run(
          id,
          c.atMs,
          c.text,
          JSON.stringify(c.lines),
          c.hash,
          c.embedding ? c.model : null,
          c.embedding ? toBlob(c.embedding) : null,
        );
        fts.run(lastInsertRowid, fold(keywordText(c.text)));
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

  /** The `limit` recordings ranked best for `query`: `find` without the count. */
  search(query: string, opts: FindOptions = {}): Hit[] {
    return this.find(query, opts).hits;
  }

  /**
   * The `limit` recordings ranked best for `query` (of those `keep` accepts), by their best chunk, each with every line
   * that holds the query; and how many recordings match in all.
   * Keyword ranks come from FTS5's bm25; with `vector` (the query embedded with `model`), similarity ranks join them
   * through reciprocal rank fusion. A recording whose matching chunks all fell outside the candidates ranks after them,
   * by its best bm25, so a page past the candidates still lists every recording that matches.
   */
  find(query: string, { vector = null, model = null, limit = 50, keep = () => true }: FindOptions = {}): { hits: Hit[]; total: number } {
    type Scored = {
      id: string;
      atMs: number;
      text: string;
      lines: string;
      score: number;
      keyword: boolean;
      semantic: boolean;
    };
    const scored = new Map<number, Scored>();
    const fts = ftsQuery(query);
    // One read snapshot for both queries: the daemon may replace chunks (and reuse their row ids) in between.
    this.db.exec("BEGIN");
    try {
      type Row = { cid: number; id: string; atMs: number; text: string; lines: string };
      let rows: Row[] = [];
      if (fts) {
        rows = this.db
          .prepare(
            `SELECT c.id AS cid, c.recording_id AS id, c.at_ms AS atMs, c.text AS text, c.lines AS lines
           FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
           WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ${MAX_CANDIDATES}`,
          )
          .all(fts) as Row[];
      }
      // Then text inside words ("space" in "workspace") and text with no words ("=>"), which FTS5 misses, as #73's
      // search found them.
      // SQLite reads a pattern up to its first NUL: without them, "\0=" cannot turn into "%".
      const whole = fold(query).replace(/\0/g, "").trim();
      const pattern = `%${whole.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      const inside =
        whole.length >= 2
          ? (this.db
              .prepare(
                `SELECT c.id AS cid, c.recording_id AS id, c.at_ms AS atMs, c.text AS text, c.lines AS lines
                 FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
                 WHERE chunks_fts.text LIKE ? ESCAPE '\\' ORDER BY c.id DESC LIMIT ${MAX_CANDIDATES}`,
              )
              .all(pattern) as Row[])
          : [];
      const ranked = new Set(rows.map((r) => r.cid));
      [...rows, ...inside.filter((r) => !ranked.has(r.cid))].forEach((r, rank) =>
        scored.set(r.cid, {
          id: r.id,
          atMs: r.atMs,
          text: r.text,
          lines: r.lines,
          score: 1 / (RRF_K + rank + 1),
          keyword: true,
          semantic: false,
        }),
      );
      if (vector && model) {
        const rows = this.db
          .prepare(
            "SELECT id AS cid, recording_id AS id, at_ms AS atMs, text, lines, embedding FROM chunks WHERE model = ? AND embedding IS NOT NULL",
          )
          .all(model) as Array<{
          cid: number;
          id: string;
          atMs: number;
          text: string;
          lines: string;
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
              lines: row.lines,
              score: add,
              keyword: false,
              semantic: true,
            });
        });
      }
      const byRecording = new Map<string, Scored[]>();
      for (const c of scored.values()) byRecording.set(c.id, [...(byRecording.get(c.id) ?? []), c]);
      const top = (chunks: Scored[]) => Math.max(...chunks.map((c) => c.score));
      // Every recording the keyword queries match, not only the candidates': the count, and the pages past them.
      const rest: string[] = [];
      const seen = new Set(byRecording.keys());
      const addRest = (ids: Array<{ id: string }>) => {
        for (const { id } of ids) {
          if (seen.has(id)) continue;
          seen.add(id);
          rest.push(id);
        }
      };
      if (fts) {
        addRest(
          this.db
            .prepare(
              `SELECT c.recording_id AS id FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
               WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts)`,
            )
            .all(fts) as Array<{ id: string }>,
        );
      }
      if (whole.length >= 2) {
        addRest(
          this.db
            .prepare(
              `SELECT c.recording_id AS id FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
               WHERE chunks_fts.text LIKE ? ESCAPE '\\' ORDER BY c.id DESC`,
            )
            .all(pattern) as Array<{ id: string }>,
        );
      }
      // Each shown recording's matching chunks, not only the candidates: a common word can fill the candidate list with
      // other recordings' chunks and leave out some of this one's matching lines. Only chunks the keyword queries
      // match: a line that holds the query is in one of them, and long recordings hold thousands of chunks.
      type Lines = { cid: number; text: string; lines: string };
      const ftsIn = this.db.prepare(
        `SELECT c.id AS cid, c.text AS text, c.lines AS lines FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
         WHERE chunks_fts MATCH ? AND c.recording_id = ?`,
      );
      const likeIn = this.db.prepare(
        `SELECT c.id AS cid, c.text AS text, c.lines AS lines FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
         WHERE chunks_fts.text LIKE ? ESCAPE '\\' AND c.recording_id = ?`,
      );
      const allIn = this.db.prepare("SELECT id AS cid, text, lines FROM chunks WHERE recording_id = ?");
      const matchingChunks = (id: string): Lines[] => {
        // A query of one character with no word in it ("=") is in neither: read the recording.
        if (!fts && whole.length < 2) return allIn.all(id) as Lines[];
        const byCid = new Map<number, Lines>();
        if (fts) for (const c of ftsIn.all(fts, id) as Lines[]) byCid.set(c.cid, c);
        if (whole.length >= 2) for (const c of likeIn.all(pattern, id) as Lines[]) byCid.set(c.cid, c);
        return [...byCid.values()];
      };
      const order: Array<[string, Scored[]]> = [
        ...[...byRecording.entries()].filter(([id]) => keep(id)).sort(([, a], [, b]) => top(b) - top(a)),
        ...rest.filter(keep).map((id): [string, Scored[]] => [id, []]),
      ];
      const page = order.slice(0, limit).map(([id, candidates]) => {
        const mine = matchingChunks(id);
        // Past the candidates, the recording's own matching chunks stand in for them.
        const chunks: Array<Pick<Scored, "text" | "lines" | "score" | "keyword" | "semantic">> = candidates.length
          ? candidates
          : mine.map((c) => ({ ...c, score: 0, keyword: true, semantic: false }));
        // Lines that hold the query, in time order (the title first); then, best first, the closest line of each
        // candidate window that matched without one (by meaning, or by some of the query's words).
        const exact: LineHit[] = [];
        for (const c of mine) {
          const found = matchingLines(c.text, query);
          if (!found.full) continue;
          const lines = c.text.split("\n");
          const sources = JSON.parse(c.lines) as LineSource[];
          for (const i of found.lines) exact.push({ ...sources[i]!, snippet: snippetOf(lines[i]!, query) });
        }
        const near = chunks
          .map((c) => ({ c, found: matchingLines(c.text, query) }))
          .filter(({ found }) => !found.full)
          .sort((a, b) => b.c.score - a.c.score)
          .map(({ c, found }) => {
            const i = found.lines[0]!;
            return { ...(JSON.parse(c.lines) as LineSource[])[i]!, snippet: snippetOf(c.text.split("\n")[i]!, query) };
          });
        exact.sort((a, b) => a.ms - b.ms);
        const hits = [...exact, ...near];
        const keyword = chunks.some((c) => c.keyword);
        const semantic = chunks.some((c) => c.semantic);
        return {
          id,
          match: keyword && semantic ? "both" : keyword ? "keyword" : "semantic",
          hits: hits.slice(0, MAX_HITS),
          totalHits: hits.length,
        } satisfies Hit;
      });
      return { hits: page, total: order.length };
    } finally {
      this.db.exec("COMMIT");
    }
  }

  close(): void {
    this.db.close();
  }
}

// ---- Substring scan: recordings the index does not hold (just processed, or no index at all) ----

/**
 * Every line holding `needle`, over the text the index would hold (so the same privacy rule applies: no typed values,
 * bodies or headers), for a recording the index does not hold yet. Unlike #73's `findRecordingMatch` behind
 * list_recordings, which reads everything.
 */
async function scanRecording(store: RecordingStore, meta: RecordingMeta, needle: string): Promise<LineHit[]> {
  const [transcript, events, ocr] = await Promise.all([
    store.readTranscript(meta.id),
    store.readEvents(meta.id, meta),
    store.readOcr(meta.id),
  ]);
  const want = fold(needle);
  return buildChunks(meta, transcript, events, ocr).flatMap((chunk) =>
    chunk.text.split("\n").flatMap((line, i) => {
      if (!fold(bodyOf(line)).includes(want)) return [];
      // Until processing ends, late events can still arrive and renumber the ones after them: point at the moment.
      // Ready and failed recordings take no more events (the daemon's addEvents).
      const { event, ...source } = chunk.lines[i]!;
      const frozen = meta.status === "ready" || meta.status === "failed";
      return [{ ...source, ...(event !== undefined && frozen && { event }), snippet: snippetOf(line, needle) }];
    }),
  );
}

/** A hit's ref and viewer path: the event when it came from one, else its moment, else (the title) the recording. */
function toHit(meta: RecordingMeta, h: LineHit): SearchHit {
  const anchor = h.event !== undefined ? { eventIndex: h.event } : h.ms !== TITLE_AT ? { atMs: h.ms } : {};
  return {
    source: h.source,
    ...(h.ms !== TITLE_AT && { atMs: h.ms }),
    ...(h.event !== undefined && { event: h.event }),
    snippet: h.snippet,
    ref: recordingRef(meta, h.ms === TITLE_AT ? { slug: true } : anchor),
    viewerPath: viewerPathFor(meta.id, anchor),
  };
}

function toResult(meta: RecordingMeta, match: SearchMatch, hits: LineHit[], totalHits = hits.length): SearchResult {
  return {
    id: meta.id,
    ...(meta.number !== undefined && { number: meta.number }),
    ...(meta.title && { title: meta.title }),
    createdAt: meta.createdAt,
    match,
    hits: hits.slice(0, MAX_HITS).map((h) => toHit(meta, h)),
    totalHits,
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
    /** Only recordings or only screenshots, before the limit applies. */
    kind?: RecordingKind;
    /** The index failed (a damaged file): this search scans files instead. */
    onIndexError?: (err: unknown) => void;
  },
): Promise<SearchResponse & { scanned?: { searched: number; total: number } }> {
  const limit = opts.limit ?? 20;
  const metas = (await store.list()).filter((m) => !opts.kind || (m.kind ?? "recording") === opts.kind);
  const byId = new Map(metas.map((m) => [m.id, m]));
  let indexed: Map<string, unknown> = new Map();
  const results: SearchResult[] = [];
  let mode: SearchMode = "substring";
  let model: string | undefined;
  let total = 0;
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
      const found = opts.index.find(query, { vector, model: indexModel, limit, keep: (id) => byId.has(id) });
      total = found.total;
      for (const hit of found.hits) {
        const meta = byId.get(hit.id);
        if (meta) results.push(toResult(meta, hit.match, hit.hits, hit.totalHits));
      }
    }
  } catch (err) {
    opts.onIndexError?.(err);
    indexed = new Map();
    results.length = 0;
    mode = "substring";
    model = undefined;
    total = 0;
  }

  const found = new Set(results.map((r) => r.id));
  const unindexed = metas.filter((m) => !indexed.has(m.id) && !found.has(m.id) && m.status !== "recording");
  const needle = query.trim().toLowerCase();
  let scanned: { searched: number; total: number } | undefined;
  // Scanned even when the index filled the page: the recordings it does not hold count towards the total.
  if (needle && unindexed.length) {
    const pool = unindexed.slice(0, MAX_SCAN);
    if (unindexed.length > pool.length) scanned = { searched: pool.length, total: unindexed.length };
    const matches = await mapLimit(pool, 4, (m) => scanRecording(store, m, needle).catch(() => []));
    pool.forEach((m, i) => {
      const hits = matches[i];
      if (!hits?.length) return;
      total++;
      if (results.length < limit) results.push(toResult(m, "substring", hits));
    });
  }
  return {
    mode,
    ...(model && { model }),
    results,
    total,
    ...(scanned && { scanned }),
  };
}
