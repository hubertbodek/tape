import { randomBytes } from "node:crypto";
import { appendFile, mkdir, open, readdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  formatTimeAnchor,
  ID_RE,
  parseRecordingRef,
  recordingRef,
  RefError,
  slugifyTitle,
  viewerPathFor,
  type ParsedRecordingRef,
} from "./refs.ts";
import type { CapturedEvent, IndexedEvent, OcrFrame, RecordingMeta, Redactions, TranscriptSegment } from "./types.ts";

export { formatTimeAnchor, ID_RE, parseRecordingRef, recordingRef, RefError, slugifyTitle, viewerPathFor, type ParsedRecordingRef };

export class RecordingNotFoundError extends Error {
  readonly status = 404;
  readonly code = "NOT_FOUND";
  constructor(message: string) {
    super(message);
    this.name = "RecordingNotFoundError";
  }
}

export const DEFAULT_PORT = 47823;

export function tapeHome(): string {
  return process.env.TAPE_HOME ?? join(homedir(), "Library", "Application Support", "Tape");
}

export function serverUrl(): string {
  return process.env.TAPE_URL ?? `http://localhost:${process.env.TAPE_PORT ?? DEFAULT_PORT}`;
}

export function recordingLink(id: string, base = serverUrl()): string {
  return `${base.replace(/\/$/, "")}/r/${id}`;
}

export function newRecordingId(): string {
  // 10 chars of base36: unique directory name on disk; user-facing refs use the sequential tape number.
  const bytes = randomBytes(10);
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

export class RecordingStore {
  readonly root: string;
  private seqLock: Promise<void> = Promise.resolve();
  /** One redactions.json write at a time per recording, within this process. */
  private redactionLocks = new Map<string, Promise<void>>();

  constructor(home = tapeHome()) {
    this.root = join(home, "recordings");
  }

  dir(id: string): string {
    if (!ID_RE.test(id)) throw new Error(`Invalid recording id: ${id}`);
    return join(this.root, id);
  }

  file(id: string, name: string): string {
    return join(this.dir(id), name);
  }

  /**
   * Allocates the next monotonic local tape number (#1, #2, ...) for this library.
   * Each number is claimed atomically via `O_CREAT | O_EXCL` under `<root>/.numbers/<n>`, so
   * concurrent processes can never collide or need stale-lock reclamation, and deleted recordings
   * never reuse numbers. `<root>/.counter` is maintained as a best-effort high-water mark.
   */
  private async nextNumber(): Promise<number> {
    let allocated = 1;
    const run = this.seqLock.then(async () => {
      const claimsDir = join(this.root, ".numbers");
      await mkdir(claimsDir, { recursive: true });
      const counterPath = join(this.root, ".counter");
      let current = 0;
      try {
        const parsed = Number.parseInt((await readFile(counterPath, "utf8")).trim(), 10);
        if (Number.isSafeInteger(parsed) && parsed > 0) current = parsed;
      } catch {
        // Missing or unreadable counter: recover from existing recordings and claims below.
      }
      const [existing, claims] = await Promise.all([this.list(), readdir(claimsDir).catch(() => [] as string[])]);
      for (const m of existing) {
        if (typeof m.number === "number" && Number.isSafeInteger(m.number) && m.number > current) current = m.number;
      }
      for (const name of claims) {
        if (/^\d+$/.test(name)) {
          const n = Number.parseInt(name, 10);
          if (Number.isSafeInteger(n) && n > current) current = n;
        }
      }
      let candidate = current + 1;
      for (;;) {
        try {
          const fh = await open(join(claimsDir, String(candidate)), "wx");
          await fh.close();
          allocated = candidate;
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            candidate++;
            continue;
          }
          throw err;
        }
      }
      try {
        const latest = Number.parseInt((await readFile(counterPath, "utf8").catch(() => "")).trim(), 10);
        if (!Number.isSafeInteger(latest) || allocated > latest) {
          const tmp = `${counterPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
          await writeFile(tmp, `${allocated}\n`);
          await rename(tmp, counterPath);
        }
      } catch {
        // Claim files in `.numbers/` remain authoritative even if the watermark write races.
      }
    });
    this.seqLock = run.catch(() => {});
    await run;
    return allocated;
  }

  async create(meta: Omit<RecordingMeta, "id" | "createdAt" | "status"> & Partial<RecordingMeta>): Promise<RecordingMeta> {
    const id = meta.id ?? newRecordingId();
    const number = meta.number ?? (await this.nextNumber());
    await mkdir(this.dir(id), { recursive: true });
    const full: RecordingMeta = {
      createdAt: new Date().toISOString(),
      status: "recording",
      ...meta,
      id,
      number,
    };
    await this.writeMeta(full);
    await writeFile(this.file(id, "events.jsonl"), "", { flag: "a" });
    return full;
  }

  /** Resolves a tape:// ref, number, "latest", id, or legacy URL into its RecordingMeta and parsed anchor. */
  async resolve(ref: string | ParsedRecordingRef): Promise<{ meta: RecordingMeta; parsed: ParsedRecordingRef }> {
    const parsed = typeof ref === "string" ? parseRecordingRef(ref) : ref;
    const { target } = parsed;
    if (target.kind === "id") {
      return { meta: await this.readMeta(target.id), parsed };
    }
    const all = await this.list();
    if (target.kind === "latest") {
      const latest = all.find((m) => m.status !== "recording") ?? all[0];
      if (!latest) throw new RecordingNotFoundError("No recordings yet");
      return { meta: latest, parsed };
    }
    const byNumber = all.find((m) => m.number === target.number);
    if (byNumber) return { meta: byNumber, parsed };
    // Fallback if a legacy recording happened to have an all-digit id.
    const asId = String(target.number);
    if (ID_RE.test(asId) && (await this.exists(asId))) {
      return { meta: await this.readMeta(asId), parsed };
    }
    throw new RecordingNotFoundError(`Recording #${target.number} not found`);
  }

  /**
   * Waits briefly while a just-stopped recording finishes probing/transcription so an immediate paste
   * after stop returns the complete transcript in one call. Never waits while still actively recording.
   */
  async waitUntilProcessed(id: string, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<RecordingMeta> {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const pollMs = opts.pollMs ?? 250;
    let meta = await this.readMeta(id);
    if (meta.status !== "processing" || timeoutMs <= 0) return meta;
    const deadline = Date.now() + timeoutMs;
    while (meta.status === "processing" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
      try {
        meta = await this.readMeta(id);
      } catch (err) {
        if (err instanceof RecordingNotFoundError || (err as NodeJS.ErrnoException).code === "ENOENT") throw err;
      }
    }
    return meta;
  }

  async exists(id: string): Promise<boolean> {
    try {
      await stat(this.file(id, "meta.json"));
      return true;
    } catch {
      return false;
    }
  }

  async readMeta(id: string): Promise<RecordingMeta> {
    try {
      return JSON.parse(await readFile(this.file(id, "meta.json"), "utf8")) as RecordingMeta;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new RecordingNotFoundError(`Recording ${id} not found`);
      throw err;
    }
  }

  async writeMeta(meta: RecordingMeta): Promise<void> {
    const target = this.file(meta.id, "meta.json");
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(meta, null, 2));
    await rename(tmp, target);
  }

  async updateMeta(id: string, patch: (meta: RecordingMeta) => RecordingMeta | void): Promise<RecordingMeta> {
    const meta = await this.readMeta(id);
    const next = patch(meta) ?? meta;
    await this.writeMeta(next);
    return next;
  }

  async appendEvents(id: string, events: CapturedEvent[]): Promise<void> {
    if (events.length === 0) return;
    await appendFile(this.file(id, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }

  async readRawEvents(id: string): Promise<CapturedEvent[]> {
    let text: string;
    try {
      text = await readFile(this.file(id, "events.jsonl"), "utf8");
    } catch {
      return [];
    }
    const out: CapturedEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as CapturedEvent);
      } catch {
        // A torn last line from a crash: skip it rather than lose the recording.
      }
    }
    return out;
  }

  /** Events in time order, on the recording clock, with stable indexes. */
  async readEvents(id: string, meta?: RecordingMeta): Promise<IndexedEvent[]> {
    const m = meta ?? (await this.readMeta(id));
    return indexEvents(await this.readRawEvents(id), m);
  }

  async readTranscript(id: string): Promise<TranscriptSegment[] | null> {
    try {
      return JSON.parse(await readFile(this.file(id, "transcript.json"), "utf8")) as TranscriptSegment[];
    } catch {
      return null;
    }
  }

  /** Ms where the screen visibly changed (keyframes.json); null before processing wrote it. */
  async readKeyframes(id: string): Promise<number[] | null> {
    try {
      const list = JSON.parse(await readFile(this.file(id, "keyframes.json"), "utf8")) as unknown;
      return Array.isArray(list) ? list.filter((ms): ms is number => typeof ms === "number") : null;
    } catch {
      return null;
    }
  }

  /** The text on screen at each keyframe (ocr.json); null without OCR (no helper, or before processing). */
  async readOcr(id: string): Promise<OcrFrame[] | null> {
    try {
      return JSON.parse(await readFile(this.file(id, "ocr.json"), "utf8")) as OcrFrame[];
    } catch {
      return null;
    }
  }

  /** Writes keyframes.json and, with OCR, ocr.json; each lands whole (a temp file renamed into place). */
  async writeScreen(id: string, keyframes: number[], ocr: OcrFrame[] | null): Promise<void> {
    const put = async (name: string, value: unknown) => {
      const target = this.file(id, name);
      const tmp = `${target}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(value));
      await rename(tmp, target);
    };
    if (ocr) await put("ocr.json", ocr);
    await put("keyframes.json", keyframes);
  }

  /** redactions.json: the areas masked in frames sent to agents (redact.ts); empty before anything was found. */
  async readRedactions(id: string): Promise<Redactions> {
    try {
      const r = JSON.parse(await readFile(this.file(id, "redactions.json"), "utf8")) as Partial<Redactions>;
      return { regions: Array.isArray(r.regions) ? r.regions : [], scanned: Array.isArray(r.scanned) ? r.scanned : [] };
    } catch {
      return { regions: [], scanned: [] };
    }
  }

  /**
   * Reads redactions.json, applies `patch` and writes it whole. The daemon (the viewer's toggles) and each agent's MCP
   * server (frames read on demand) both write it, so callers do their slow work first and patch with what they found,
   * and the read and write happen under a lock directory every process respects.
   */
  async updateRedactions(id: string, patch: (r: Redactions) => void): Promise<Redactions> {
    const run = (this.redactionLocks.get(id) ?? Promise.resolve()).then(async () => {
      const target = this.file(id, "redactions.json");
      const release = await lockDir(`${target}.lock`);
      try {
        const r = await this.readRedactions(id);
        patch(r);
        const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
        await writeFile(tmp, JSON.stringify(r));
        await rename(tmp, target);
        return r;
      } finally {
        await release();
      }
    });
    this.redactionLocks.set(
      id,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async list(): Promise<RecordingMeta[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }
    const metas = await Promise.all(names.filter((n) => ID_RE.test(n)).map((n) => this.readMeta(n).catch(() => null)));
    return metas.filter((m): m is RecordingMeta => m !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

/**
 * Sorts events by time, drops ones outside the recording window (with a small grace margin),
 * and assigns indexes. Indexes depend only on the stored events, so they stay stable across reads.
 */
export function indexEvents(events: CapturedEvent[], meta: RecordingMeta): IndexedEvent[] {
  events = dropFallbackDuplicates(events);
  const start = meta.startedAtMs;
  const end = meta.endedAtMs ?? (meta.durationMs !== undefined ? start + meta.durationMs : Infinity);
  const graceMs = 1500;
  return events
    .map((e, order) => ({ e, order }))
    .filter(({ e }) => e.t >= start - graceMs && e.t <= end + graceMs)
    .sort((a, b) => a.e.t - b.e.t || a.order - b.order)
    .map(({ e }, index) => ({ ...e, index, ms: Math.max(0, e.t - start) }));
}

/**
 * The extension reports each fetch/XHR twice: from the page hook (with bodies) and from
 * chrome.webRequest (requestId "w…", no bodies, a fallback for pages without the hook).
 * Keep the hook's copy; keep a fallback only when no hook event matches it.
 */
export function dropFallbackDuplicates(events: CapturedEvent[]): CapturedEvent[] {
  const hooked = new Map<string, number[]>();
  for (const e of events) {
    if (e.kind === "network" && !e.requestId.startsWith("w") && (e.resourceType === "fetch" || e.resourceType === "xhr")) {
      const key = `${e.method} ${e.url}`;
      const list = hooked.get(key) ?? [];
      list.push(e.t);
      hooked.set(key, list);
    }
  }
  if (hooked.size === 0) return events;
  return events.filter((e) => {
    if (e.kind !== "network" || !e.requestId.startsWith("w") || e.resourceType !== "xhr") return true;
    const times = hooked.get(`${e.method} ${e.url}`);
    if (!times) return true;
    const i = times.findIndex((t) => Math.abs(t - e.t) <= 2000);
    if (i === -1) return true;
    times.splice(i, 1); // each hook event absorbs one fallback
    return false;
  });
}

/** A lock held by another process this long is left over from a crash: a read and a write take milliseconds. */
const STALE_LOCK_MS = 10_000;

/** Takes the lock directory `dir` (mkdir is atomic across processes), waiting for its holder; returns its release. */
async function lockDir(dir: string): Promise<() => Promise<void>> {
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      await mkdir(dir);
      return () => rmdir(dir).catch(() => undefined);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const held = await stat(dir).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0,
      );
      if (held > STALE_LOCK_MS) await rmdir(dir).catch(() => undefined);
      else await new Promise((r) => setTimeout(r, wait));
    }
  }
}
