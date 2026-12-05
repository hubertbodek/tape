import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CapturedEvent, IndexedEvent, RecordingMeta, TranscriptSegment } from "./types.ts";

export const DEFAULT_PORT = 47823;

export function tasmaHome(): string {
  return process.env.TASMA_HOME ?? join(homedir(), "Library", "Application Support", "Tasma");
}

export function serverUrl(): string {
  return process.env.TASMA_URL ?? `http://localhost:${process.env.TASMA_PORT ?? DEFAULT_PORT}`;
}

export function recordingLink(id: string, base = serverUrl()): string {
  return `${base.replace(/\/$/, "")}/r/${id}`;
}

const ID_RE = /^[a-z0-9]{6,32}$/;

/** Accepts a bare id or any link that ends in /r/<id> (with optional query or hash). */
export function parseRecordingRef(ref: string): string {
  const trimmed = ref.trim();
  if (ID_RE.test(trimmed)) return trimmed;
  const m = trimmed.match(/\/r\/([a-z0-9]{6,32})(?:[/?#]|$)/);
  if (m) return m[1]!;
  throw new Error(`Not a Tasma recording id or link: ${ref}`);
}

export function newRecordingId(): string {
  // 10 chars of base36: short enough to read aloud, enough entropy for one person's library.
  const bytes = randomBytes(10);
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

export class RecordingStore {
  readonly root: string;

  constructor(home = tasmaHome()) {
    this.root = join(home, "recordings");
  }

  dir(id: string): string {
    if (!ID_RE.test(id)) throw new Error(`Invalid recording id: ${id}`);
    return join(this.root, id);
  }

  file(id: string, name: string): string {
    return join(this.dir(id), name);
  }

  async create(meta: Omit<RecordingMeta, "id" | "createdAt" | "status"> & Partial<RecordingMeta>): Promise<RecordingMeta> {
    const id = meta.id ?? newRecordingId();
    await mkdir(this.dir(id), { recursive: true });
    const full: RecordingMeta = {
      createdAt: new Date().toISOString(),
      status: "recording",
      ...meta,
      id,
    };
    await this.writeMeta(full);
    await writeFile(this.file(id, "events.jsonl"), "", { flag: "a" });
    return full;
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
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Recording ${id} not found in ${this.root}`);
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

  async list(): Promise<RecordingMeta[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }
    const metas = await Promise.all(
      names.filter((n) => ID_RE.test(n)).map((n) => this.readMeta(n).catch(() => null)),
    );
    return metas
      .filter((m): m is RecordingMeta => m !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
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
