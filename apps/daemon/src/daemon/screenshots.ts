// The daemon's side of screenshots (#111): Tape.app uploads the picture, the daemon stores it as a
// library item, asks the browser in front for its context, and takes the editor's saves.
//
//   POST /api/screenshots?mode=&scale=&scope=&app=&capturedAtMs=   body: the PNG as taken
//   GET  /api/recordings/<id>/image.png | original.png | annotations
//   PUT  /api/recordings/<id>/image          body: the flattened PNG (annotations and crop applied)
//   PUT  /api/recordings/<id>/annotations    body: AnnotationsFile
//
// The editor saves both as one: PUT annotations?staged=1 keeps them aside, and PUT image?annotations=staged
// publishes the picture and those annotations together. A save that fails halfway changes nothing, so the
// stored annotations always describe the stored picture.
import { randomBytes } from "node:crypto";
import { copyFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";
import {
  emptyAnnotations,
  MAX_PNG_BYTES,
  parseAnnotations,
  pngSize,
  scaledImage,
  screenshotMode,
  selectContext,
} from "../core/screenshot.ts";
import type { RecordingStore } from "../core/store.ts";
import type { AnnotationsFile, CaptureScope, CaptureSource, RecordingMeta, StoredEvent } from "../core/types.ts";
import { sanitizeEvents } from "./sanitize.ts";

/** How long a browser gets to answer with its snapshot; an extension from before screenshots never does. */
const SNAPSHOT_WAIT_MS = 1500;

/** An extension connection, as much of it as a snapshot needs. */
export interface SnapshotClient {
  ws: WebSocket;
  source?: CaptureSource;
  /** The app that owns the connection ("Google Chrome"), when macOS could tell. */
  app?: Promise<string | undefined>;
}

export interface ScreenshotDeps {
  store: RecordingStore;
  log: (msg: string) => void;
  clients: () => Iterable<SnapshotClient>;
  /** Tells open viewers the item changed. */
  changed: (meta: RecordingMeta) => void;
  /** Counts a job as processing until it settles (the daemon's `track`). */
  track: (id: string, job: Promise<RecordingMeta>) => Promise<RecordingMeta>;
  /** False once the daemon is shutting down. */
  open: () => boolean;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  sendFile: (req: IncomingMessage, res: ServerResponse, file: string, type?: string) => Promise<unknown>;
  /** Adds `ref` and `link` to a meta, as every recording answer has them. */
  withRefs: (meta: RecordingMeta) => unknown;
  /** The server's own rule for requests that change something: no Origin, Tape's viewer or Tape's extension. */
  trustedOrigin: (req: IncomingMessage) => boolean;
  snapshotWaitMs?: number;
  /** A screenshot was just made (in Auto it is headed for the Tape Server, and named by id, from here on). */
  created?: (meta: RecordingMeta) => void;
  /** An item's files changed after a save (a sent screenshot sends them again). */
  edited?: (meta: RecordingMeta, files: ("image.png" | "poster.jpg" | "meta.json")[]) => void;
}

interface Snapshot {
  source: CaptureSource;
  /** The browser said its front tab's window has the keyboard. */
  focused: boolean;
  tab?: { url: string; title?: string };
  events: StoredEvent[];
}

interface Pending {
  waiting: Set<SnapshotClient>;
  capturedAtMs: number;
  got: Snapshot[];
  done: () => void;
}

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw httpError(413, "the picture is too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readPng(req: IncomingMessage): Promise<{ png: Buffer; width: number; height: number }> {
  const png = await readRaw(req, MAX_PNG_BYTES);
  const size = pngSize(png);
  if (!size) throw httpError(400, "the body must be a PNG image");
  return { png, ...size };
}

export function createScreenshots(deps: ScreenshotDeps) {
  const { store, log } = deps;
  const pending = new Map<string, Pending>();

  async function writeAtomic(id: string, name: string, data: Buffer | string) {
    const target = store.file(id, name);
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, target);
  }

  const posters = new Map<string, Promise<void>>();

  /**
   * The library card's picture: small, and made from image.png, so it never shows what an annotation hides.
   * One at a time per screenshot, so the poster of an older image.png never lands after a newer one's; and
   * when it cannot be made, the one on disk goes, because it may show what the picture now hides.
   */
  function writePoster(id: string): Promise<void> {
    const job = (posters.get(id) ?? Promise.resolve()).then(async () => {
      try {
        await writeAtomic(id, "poster.jpg", await scaledImage(store.file(id, "image.png"), { size: "small" }));
      } catch (err) {
        await rm(store.file(id, "poster.jpg"), { force: true }).catch(() => {});
        log(`screenshot ${id}: no poster (${(err as Error).message.slice(0, 200)})`);
      }
    });
    posters.set(id, job);
    void job.then(() => {
      if (posters.get(id) === job) posters.delete(id);
    });
    return job;
  }

  /**
   * Asks the browsers in front for their snapshot: the tab in front, recent console errors and failed
   * requests. `app` names the app in front; only an extension running in that app is asked, so a picture of
   * another app carries nothing from a browser behind it. Without `app` (tests, curl) every browser is asked.
   */
  async function collectContext(scope: CaptureScope, app: string | undefined, capturedAtMs: number): Promise<Snapshot[]> {
    const targets: SnapshotClient[] = [];
    for (const c of deps.clients()) {
      if (c.ws.readyState !== c.ws.OPEN) continue;
      if (app !== undefined && (await c.app?.catch(() => undefined)) !== app) continue;
      if (c.source) targets.push(c);
    }
    if (!targets.length) return [];
    const snapshotId = randomBytes(8).toString("hex");
    const entry: Pending = { waiting: new Set(targets), capturedAtMs, got: [], done: () => {} };
    pending.set(snapshotId, entry);
    const all = new Promise<void>((resolve) => (entry.done = resolve));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, deps.snapshotWaitMs ?? SNAPSHOT_WAIT_MS)));
    for (const c of targets) c.ws.send(JSON.stringify({ type: "snapshot", snapshotId, scope }));
    await Promise.race([all, timeout]);
    clearTimeout(timer);
    pending.delete(snapshotId);
    return entry.got;
  }

  /** A browser's answer to a snapshot request (the extension socket's "snapshot" message). */
  function onSnapshot(client: SnapshotClient, msg: { snapshotId?: unknown; tab?: unknown; focused?: unknown; events?: unknown }) {
    const entry = typeof msg.snapshotId === "string" ? pending.get(msg.snapshotId) : undefined;
    if (!entry || !client.source || !entry.waiting.delete(client)) return;
    const tab = msg.tab && typeof msg.tab === "object" ? (msg.tab as Record<string, unknown>) : null;
    // The tab goes through the same sanitizer as a recording's "tab" event: known fields, capped sizes.
    const [tabEvent] = tab ? sanitizeEvents([{ ...tab, kind: "tab", t: entry.capturedAtMs, initial: true }], client.source.id) : [];
    const events = sanitizeEvents(Array.isArray(msg.events) ? msg.events : [], client.source.id);
    entry.got.push({
      source: client.source,
      focused: msg.focused === true,
      ...(tabEvent?.kind === "tab" && tabEvent.url && { tab: { url: tabEvent.url, ...(tabEvent.title && { title: tabEvent.title }) } }),
      events: tabEvent ? [tabEvent, ...events] : events,
    });
    if (entry.waiting.size === 0) entry.done();
  }

  async function finish(id: string, scope: CaptureScope, app: string | undefined, capturedAtMs: number): Promise<RecordingMeta> {
    const [answers] = await Promise.all([collectContext(scope, app, capturedAtMs), writePoster(id)]);
    // A browser with two profiles answers twice, each with its own tab in front. With Capture Active Tab Only,
    // the one whose window has the keyboard is the tab in front. When none says so (the focus was elsewhere
    // when they were asked), all are kept, as a recording keeps each profile's active tab.
    const focused = scope === "activeTab" ? answers.filter((s) => s.focused) : [];
    const snapshots = focused.length ? focused : answers;
    const events = selectContext(
      snapshots.flatMap((s) => s.events),
      capturedAtMs,
    );
    await store.appendEvents(id, events);
    const page = snapshots.find((s) => s.tab)?.tab;
    const meta = await store.updateMeta(id, (m) => {
      if (snapshots.length) m.sources = snapshots.map((s) => s.source);
      // The context reads as a timeline that ends with the picture, so time 0 is its earliest event.
      m.startedAtMs = Math.min(capturedAtMs, ...events.map((e) => e.t));
      if (m.screenshot && page) m.screenshot.page = page;
      if (!m.title) {
        const title = page?.title ?? (app ? `Screenshot of ${app}` : undefined);
        if (title) {
          m.title = title.slice(0, 200);
          m.titleGenerated = true;
        }
      }
      m.status = "ready";
    });
    deps.changed(meta);
    log(`screenshot ${id} ready (${events.length} context event${events.length === 1 ? "" : "s"})`);
    return meta;
  }

  async function create(req: IncomingMessage, url: URL): Promise<RecordingMeta> {
    if (!deps.open()) throw httpError(503, "Tape's daemon is shutting down");
    const { png, width, height } = await readPng(req);
    const q = url.searchParams;
    const at = Number(q.get("capturedAtMs"));
    const capturedAtMs = Number.isFinite(at) && Math.abs(at - Date.now()) < 86_400_000 ? Math.round(at) : Date.now();
    const scale = Number(q.get("scale"));
    const app = q.get("app")?.trim().slice(0, 100) || undefined;
    const scope: CaptureScope = q.get("scope") === "allTabs" ? "allTabs" : "activeTab";
    const mode = screenshotMode(q.get("mode"));
    const meta = await store.create({
      kind: "screenshot",
      status: "processing",
      startedAtMs: capturedAtMs,
      endedAtMs: capturedAtMs,
      captureScope: scope,
      host: { os: "macOS" },
      screenshot: {
        width,
        height,
        ...(scale >= 1 && scale <= 4 && { scale }),
        ...(mode && { mode }),
        capturedAtMs,
        ...(app && { app }),
        revision: 1,
      },
    });
    deps.created?.(meta);
    await writeAtomic(meta.id, "original.png", png);
    // Until the editor saves, the flattened picture is the original (a clone on APFS, so it costs no disk).
    await copyFile(store.file(meta.id, "original.png"), store.file(meta.id, "image.png"));
    deps.changed(meta);
    log(`screenshot ${meta.id} taken (${width}×${height})`);
    void deps
      .track(
        meta.id,
        finish(meta.id, scope, app, capturedAtMs).catch(async (err: Error) => {
          log(`screenshot ${meta.id}: ${err.message}`);
          // The picture is stored; only its context failed.
          const ready = await store.updateMeta(meta.id, (m) => {
            m.status = "ready";
          });
          deps.changed(ready);
          return ready;
        }),
      )
      .catch(() => {});
    return meta;
  }

  const STAGED = "annotations.staged.json";

  /**
   * The editor's save: the flattened picture, and with `staged` the annotations it was drawn from, sent just
   * before. The original stays as it was taken.
   */
  async function saveImage(id: string, req: IncomingMessage, staged: boolean): Promise<RecordingMeta> {
    const { png, width, height } = await readPng(req);
    let file: AnnotationsFile | undefined;
    if (staged) {
      try {
        file = parseAnnotations(JSON.parse(await readFile(store.file(id, STAGED), "utf8")));
      } catch {
        throw httpError(409, "send the annotations first: PUT annotations?staged=1");
      }
    }
    await writeAtomic(id, "image.png", png);
    if (file) await rename(store.file(id, STAGED), store.file(id, "annotations.json"));
    // The poster first: a library that reads the new revision asks for the poster under that revision's
    // address once, so the one on disk must already be the new picture's.
    await writePoster(id);
    const meta = await store.updateMeta(id, (m) => {
      if (!m.screenshot) return;
      m.screenshot.width = width;
      m.screenshot.height = height;
      m.screenshot.revision = (m.screenshot.revision ?? 1) + 1;
      if (file) markAnnotated(m, file);
    });
    deps.changed(meta);
    // On a Tape Server, the new picture replaces the old one. original.png and annotations.json never go.
    deps.edited?.(meta, ["image.png", "poster.jpg", "meta.json"]);
    return meta;
  }

  function markAnnotated(m: RecordingMeta, file: AnnotationsFile) {
    if (!m.screenshot) return;
    if (file.items.length || file.crop) m.screenshot.annotated = true;
    else delete m.screenshot.annotated;
  }

  /** With `staged` the annotations wait, unpublished, for the picture drawn from them (saveImage). */
  async function saveAnnotations(id: string, body: unknown, staged: boolean): Promise<RecordingMeta> {
    const file = parseAnnotations(body);
    await writeAtomic(id, staged ? STAGED : "annotations.json", JSON.stringify(file, null, 2));
    if (staged) return store.readMeta(id);
    const meta = await store.updateMeta(id, (m) => markAnnotated(m, file));
    deps.changed(meta);
    return meta;
  }

  async function readAnnotations(id: string, meta: RecordingMeta) {
    try {
      return parseAnnotations(JSON.parse(await readFile(store.file(id, "annotations.json"), "utf8")));
    } catch {
      const original = pngSize(await readFile(store.file(id, "original.png")).catch(() => Buffer.alloc(0)));
      const shot = meta.screenshot;
      return emptyAnnotations(original?.width ?? shot?.width ?? 1, original?.height ?? shot?.height ?? 1, shot?.scale);
    }
  }

  /** Answers a screenshot request; false when `path` is not one, so the caller goes on to its own routes. */
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, readJson: () => Promise<unknown>): Promise<boolean> {
    const method = req.method ?? "GET";
    if (url.pathname === "/api/screenshots" && method === "POST") {
      deps.json(res, 201, deps.withRefs(await create(req, url)));
      return true;
    }
    const m = url.pathname.match(/^\/api\/recordings\/([a-z0-9]+)\/(image\.png|original\.png|annotations|image)$/);
    if (!m) return false;
    const id = m[1]!;
    const sub = m[2]!;
    const meta = (await store.exists(id)) ? await store.readMeta(id) : null;
    if (meta?.kind !== "screenshot") {
      deps.json(res, 404, { error: `screenshot ${id} not found` });
      return true;
    }
    const reads = method === "GET" || method === "HEAD";
    if (reads && sub === "original.png") {
      // This file holds what an annotation hides, and only Tape.app's editor reads it. A page on another
      // site cannot read a picture's pixels, but it must not get to embed this one either.
      const site = req.headers["sec-fetch-site"];
      if ((site !== undefined && site !== "same-origin" && site !== "none") || !deps.trustedOrigin(req)) {
        deps.json(res, 403, { error: "forbidden origin" });
        return true;
      }
      res.setHeader("cross-origin-resource-policy", "same-origin");
    }
    if (reads && (sub === "image.png" || sub === "original.png")) await deps.sendFile(req, res, store.file(id, sub));
    else if (method === "GET" && sub === "annotations") deps.json(res, 200, await readAnnotations(id, meta));
    else if (method === "PUT" && sub === "image")
      deps.json(res, 200, deps.withRefs(await saveImage(id, req, url.searchParams.get("annotations") === "staged")));
    else if (method === "PUT" && sub === "annotations")
      deps.json(res, 200, deps.withRefs(await saveAnnotations(id, await readJson(), url.searchParams.get("staged") === "1")));
    else deps.json(res, 404, { error: "unknown endpoint" });
    return true;
  }

  return { handle, onSnapshot };
}
