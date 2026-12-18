// Keeps <TAPE_HOME>/index.db in step with the library (#92): a recording is indexed once it is ready, again when its
// title, transcript or OCR changes or an embedding model appears, and pruned when it leaves the library. One job at a
// time, in the background: stopping a recording and get_recording never wait for it.
import { ollamaEmbedder, type Embedder, type EmbedderOptions } from "../core/embeddings.ts";
import {
  buildChunks,
  contentSignature,
  embedInput,
  isCorrupt,
  SearchIndex,
  searchRecordings,
  textHash,
  type IndexedChunk,
} from "../core/search-index.ts";
import { RecordingNotFoundError, type RecordingStore } from "../core/store.ts";
import type { RecordingKind, SearchResponse } from "../core/types.ts";

export interface IndexerOptions {
  home: string;
  store: RecordingStore;
  log: (msg: string) => void;
  /** Ollama options for embeddings; `ollamaUrl: null` turns them off. */
  embed?: EmbedderOptions;
  /** Supplies the embedder instead of asking Ollama (tests). */
  embedder?: () => Promise<Embedder | null>;
  /** Called after the index changed, so open searches can ask again. */
  onChange?: () => void;
}

export interface Indexer {
  /** Indexes one recording when it is ready and changed since it was indexed. */
  schedule(id: string): void;
  /** Drops a recording from the index. */
  remove(id: string): void;
  /** Prunes recordings that left the library and indexes the ones missing or out of date. */
  reconcile(): void;
  search(query: string, opts?: { limit?: number; kind?: RecordingKind }): Promise<SearchResponse>;
  /** Resolves when every queued job has run (tests). */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const EMBED_BATCH = 16;
/** How long an answer about the installed embedding model holds before Ollama is asked again. */
const EMBEDDER_TTL_MS = 60_000;
/** A file that keeps breaking after this many rebuilds in one run is left alone: search then scans recordings. */
const MAX_REBUILDS = 3;
/** How often, and how many times, an emptied write-ahead log a reader held is tried again after a removal. */
const CHECKPOINT_RETRY_MS = 2_000;
const CHECKPOINT_TRIES = 30;

export async function createIndexer(opts: IndexerOptions): Promise<Indexer> {
  const { store, log } = opts;
  // The index is a cache: one that cannot be opened or cleared (a directory in its place, a read-only home) leaves
  // search to scan recordings, and the daemon starts as usual.
  let index: SearchIndex | null = null;
  try {
    index = await SearchIndex.open(opts.home, { create: true });
    if (!index) log("search: SQLite with FTS5 is unavailable in this Node; search scans recordings instead");
  } catch (err) {
    log(`search: could not open the index, search scans recordings instead: ${(err as Error).message}`);
  }
  let chain: Promise<void> = Promise.resolve();
  const queued = new Set<string>();
  let closing = false;
  let cached: { at: number; embedder: Promise<Embedder | null> } | null = null;

  function embedder(): Promise<Embedder | null> {
    if (opts.embedder) return opts.embedder();
    if (!cached || Date.now() - cached.at > EMBEDDER_TTL_MS) {
      cached = {
        at: Date.now(),
        embedder: ollamaEmbedder(opts.embed).catch(() => null),
      };
    }
    return cached.embedder;
  }

  function enqueue(job: () => Promise<void>) {
    chain = chain.then(async () => {
      if (closing || !index) return;
      try {
        await job();
      } catch (err) {
        log(`search: ${(err as Error).message}`);
        if (isCorrupt(err)) await rebuild(generation);
      }
    });
  }

  async function indexOne(id: string) {
    queued.delete(id);
    let meta;
    try {
      meta = await store.readMeta(id);
    } catch (err) {
      if (err instanceof RecordingNotFoundError) return removeNow(id);
      throw err;
    }
    if (meta.status !== "ready") return;
    const dir = store.dir(id);
    const engine = await embedder();
    const signature = await contentSignature(meta, dir);
    const prev = index!.state().get(id);
    if (prev && prev.signature === signature && (!engine || prev.model === engine.model)) return;

    const [transcript, events, ocr] = await Promise.all([store.readTranscript(id), store.readEvents(id, meta), store.readOcr(id)]);
    const known = index!.embeddings(id);
    const chunks: IndexedChunk[] = buildChunks(meta, transcript, events, ocr).map((c) => {
      const hash = textHash(c.text);
      const have = known.get(hash);
      // Without an engine now, keep what an earlier one embedded; with one, only its own vectors count.
      const reuse = have && (!engine || have.model === engine.model) ? have : null;
      return {
        ...c,
        hash,
        model: reuse?.model ?? null,
        embedding: reuse?.embedding ?? null,
      };
    });
    let complete = false;
    if (engine) {
      const missing = chunks.filter((c) => !c.embedding);
      try {
        for (let i = 0; i < missing.length; i += EMBED_BATCH) {
          const batch = missing.slice(i, i + EMBED_BATCH);
          const vectors = await engine.embed(batch.map(embedInput), "document");
          batch.forEach((c, j) => {
            c.embedding = vectors[j]!;
            c.model = engine.model;
          });
        }
        complete = true;
      } catch (err) {
        log(`search: embedding ${id} with ${engine.model} failed, indexed keywords only: ${(err as Error).message}`);
      }
    }
    index!.replace(id, signature, chunks, complete ? engine!.model : null);
    opts.onChange?.();
    if (complete) index!.setModel(engine!.model);
  }

  /** Counts rebuilds, so an error seen on a file that was rebuilt since does not rebuild it again. */
  let generation = 0;

  /** Builds a damaged index again from the recordings. */
  async function rebuild(seen: number) {
    if (seen !== generation) return;
    if (generation >= MAX_REBUILDS) {
      if (generation++ === MAX_REBUILDS) log("search: the index file keeps breaking; search scans recordings instead");
      return;
    }
    generation++;
    log("search: the index file is damaged; building it again");
    queued.clear();
    try {
      index?.close();
    } catch {
      // already closed
    }
    try {
      index = await SearchIndex.open(opts.home, { create: true, reset: true });
    } catch (err) {
      index = null;
      log(`search: could not rebuild the index: ${(err as Error).message}`);
    }
    if (index) reconcile();
    else log("search: could not rebuild the index; search scans recordings instead");
  }

  function removeNow(id: string) {
    if (!index!.state().has(id)) return;
    if (!index!.remove(id)) retryCheckpoint();
    opts.onChange?.();
  }

  // A reader (the MCP server) held the log while a recording was removed: its deleted text stays there until a
  // checkpoint gets through.
  // Each removal starts the count again; one timer serves them all.
  let checkpointTimer: NodeJS.Timeout | undefined;
  let checkpointTries = 0;
  function retryCheckpoint() {
    checkpointTries = CHECKPOINT_TRIES;
    if (!checkpointTimer) armCheckpoint();
  }
  function armCheckpoint() {
    checkpointTimer = setTimeout(() => {
      enqueue(async () => {
        if (index!.checkpoint()) checkpointTries = 0;
        else checkpointTries--;
        checkpointTimer = undefined;
        if (checkpointTries > 0 && !closing) armCheckpoint();
      });
    }, CHECKPOINT_RETRY_MS);
    checkpointTimer.unref();
  }

  /** The model queries embed with, or null; a damaged settings page surfaces in the search that follows. */
  function indexModel(): string | null {
    try {
      return index?.model() ?? null;
    } catch {
      return null;
    }
  }

  function schedule(id: string) {
    if (queued.has(id)) return;
    queued.add(id);
    enqueue(() => indexOne(id));
  }

  function reconcile() {
    enqueue(async () => {
      const metas = await store.list();
      const ids = new Set(metas.map((m) => m.id));
      for (const id of index!.state().keys()) if (!ids.has(id)) removeNow(id);
      for (const m of metas) if (m.status === "ready") schedule(m.id);
    });
  }

  let reconcilingFor: string | undefined;
  return {
    schedule,
    reconcile,
    remove(id) {
      queued.delete(id);
      enqueue(async () => removeNow(id));
    },
    async search(query, { limit, kind } = {}) {
      const engine = await embedder();
      // An embedding model installed (or switched) since the last pass: embed the library with it now.
      if (index && engine && engine.model !== indexModel() && reconcilingFor !== engine.model) {
        reconcilingFor = engine.model;
        log(`search: indexing the library with ${engine.model}`);
        reconcile();
      }
      return searchRecordings(store, query, {
        index,
        embedder: engine,
        limit,
        kind,
        onIndexError: (err) => {
          log(`search: ${(err as Error).message}`);
          if (!isCorrupt(err)) return;
          const seen = generation;
          enqueue(() => rebuild(seen));
        },
      });
    },
    async idle() {
      // A job may queue more (reconcile schedules each recording): wait until the chain stops growing.
      let seen: Promise<void> | null = null;
      while (seen !== chain) {
        seen = chain;
        await chain;
      }
    },
    async close() {
      closing = true;
      clearTimeout(checkpointTimer);
      await chain;
      index?.close();
      index = null;
    },
  };
}
