import { existsSync } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import { pipeline } from "node:stream";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { extractFrame, findTool, type FrameSize } from "../core/media.ts";
import { createModels, type ModelsOptions, type ModelState } from "../core/models.ts";
import { diagnosticsText, logFile, readTail } from "../core/diagnostics.ts";
import { processRecording, type ProcessOptions } from "../core/process.ts";
import { checkoutInfo, extensionHash, type CheckoutInfo } from "../core/checkout.ts";
import { allowedExtensionOrigins, chromeWebStoreUrl, EXTENSION_IDS, resolveChromeWebStoreId } from "../core/extension.ts";
import pkg from "../../package.json" with { type: "json" };
import { RELEASE, UI_DIR as BUILT_UI_DIR } from "../core/layout.ts";
import { applyPatch, DAY_MS, expired, loadSettings, retentionActive, saveSettings, settingsView } from "../core/retention.ts";
import { recordingLink, recordingRef, RecordingStore, viewerPathFor } from "../core/store.ts";
import {
  generateTitle,
  getTitleStatus,
  isValidOllamaModelName,
  pullOllamaModel,
  RECOMMENDED_OLLAMA_MODEL,
  type TitleOptions,
} from "../core/title.ts";
import { StreamBudget } from "../core/stream.ts";
import { refTokens } from "../core/tokens.ts";
import type {
  CaptureScope,
  CaptureSource,
  RecordingMeta,
  ServerConnection,
  SetupReport,
  TapeSettings,
  UploadState,
  TitlePullProgress,
  TitleStatus,
} from "../core/types.ts";
import { createAgents, type AgentOptions } from "./agents.ts";
import { createIndexer, type IndexerOptions } from "./indexer.ts";
import { appOwningPort, browserLabel } from "./peer.ts";
import { sanitizeEvents } from "./sanitize.ts";
import { createRemote, type RemoteOptions } from "./remote.ts";
import { createScreenshots } from "./screenshots.ts";

/** The built React UI (apps/ui/dist, or ui/ in the release bundle). TAPE_UI_DIR overrides it. */
const UI_DIR = process.env.TAPE_UI_DIR ?? BUILT_UI_DIR;

/** Served in place of the UI when apps/ui has not been built yet. */
const UI_MISSING = `<!doctype html><meta charset="utf-8"><title>Tape</title>
<body style="font:15px -apple-system,system-ui,sans-serif;max-width:520px;margin:80px auto;padding:0 20px;color-scheme:light dark">
<h1 style="font-size:20px">The Tape UI is not built</h1>
<p>Run <code>bun run build</code> in the repo root, then reload. For development, <code>bun run dev</code> serves it with hot reload on port 5173.</p>`;

export interface DaemonOptions {
  store?: RecordingStore;
  port?: number;
  host?: string;
  process?: ProcessOptions;
  /** How long to wait after stop for the extension's last batch before processing. */
  flushMs?: number;
  /** Replaces the `flushMs` timer: processing after a stop starts once this settles (tests hold the window open). */
  flushWindow?: (id: string) => Promise<void>;
  log?: (msg: string) => void;
  /** Where agent configs live and how their CLIs run (tests point these at a temp home). */
  agents?: AgentOptions;
  /** Reported by /api/health; defaults to this repo's git state, and to none in the release bundle. */
  checkout?: CheckoutInfo;
  /** Fingerprint of the extension this checkout ships, sent in the extension's hello. */
  extensionHash?: string;
  /** Model downloads (tests point them at a temp dir and a local fixture server). Default: <home>/models. */
  models?: Partial<ModelsOptions>;
  /** The folder the browser loads the extension from (daemon/main.ts copies it there before listening). Default: <home>/extension. */
  extensionFolder?: string;
  /** Called on POST /api/shutdown when no recording runs (main.ts closes the daemon and exits). */
  onShutdown?: () => void;
  /** Names the app behind an extension connection from its port (tests stub it). Defaults to asking macOS. */
  browserApp?: (remotePort: number) => Promise<string | undefined>;
  /**
   * Where deleted and expired recordings go. Default: ~/.Trash, or a `<id>.deleted-<ms>` folder next to the
   * recording under a TAPE_HOME (an isolated run) or when there is no Trash. Tests point it at a temp folder.
   */
  trashDir?: string;
  /** The clock data retention measures age with (tests move it forward). */
  now?: () => number;
  /** How often to check whether a day passed since the last retention pass. Default: hourly. */
  retentionCheckMs?: number;
  /** Search index options (#92). Embeddings use the title's Ollama URL unless `embed` says otherwise. */
  search?: Pick<IndexerOptions, "embed" | "embedder">;
  /** How long a browser gets to answer a screenshot's snapshot request (tests shorten it). */
  snapshotWaitMs?: number;
  /** The Tape Server queue's timing and transport (tests make chunks small and cut connections). */
  remote?: Partial<Pick<RemoteOptions, "chunkBytes" | "retryDelayMs" | "requestTimeoutMs" | "fetch">>;
}

interface ExtensionClient {
  ws: WebSocket;
  source?: CaptureSource;
  /** The app that owns the connection ("Google Chrome"); a screenshot asks the browser in front for its context. */
  app?: Promise<string | undefined>;
  /** Settles once the hello's source is named, so events never carry a half-named source. */
  named?: Promise<void>;
  alive: boolean;
}

export interface Daemon {
  server: Server;
  port: number;
  url: string;
  store: RecordingStore;
  active(): string | null;
  extensions(): CaptureSource[];
  /** Resolves when processing of `id` finished (for tests). */
  processed(id: string): Promise<RecordingMeta>;
  /** Runs a data retention pass now; resolves with the ids moved to the Trash (for tests). */
  applyRetention(): Promise<string[]>;
  /** The Tape Server connection and its upload queue. */
  remote: ReturnType<typeof createRemote>;
  /** Resolves when the search index has caught up with the library (for tests). */
  indexed(): Promise<void>;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".vtt": "text/vtt; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, max = 8 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, type?: string) {
  // Opened once, then read through that handle: the file can go meanwhile (a recording moved to the Trash while the
  // library loads its poster), and a file that went before the open is a 404, never an error with no handler, which
  // would end the daemon.
  let handle;
  try {
    handle = await open(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  const info = await handle.stat().catch(async (err: Error) => {
    await handle.close();
    throw err;
  });
  const contentType = type ?? MIME[extname(file)] ?? "application/octet-stream";
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0;
  let end = info.size - 1;
  if (range) {
    start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
    if (start >= info.size || start > end) {
      await handle.close();
      res.writeHead(416, { "content-range": `bytes */${info.size}` });
      return res.end();
    }
    res.writeHead(206, {
      "content-type": contentType,
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${info.size}`,
      "accept-ranges": "bytes",
    });
  } else {
    res.writeHead(200, { "content-type": contentType, "content-length": info.size, "accept-ranges": "bytes", "cache-control": "no-cache" });
  }
  // An empty file: a read stream with end -1 would read it all the same, so send nothing.
  if (info.size === 0) {
    await handle.close();
    return res.end();
  }
  // pipeline, not pipe: a client that goes away (a seek drops its range request) closes the file too, and a read that
  // fails midway ends the response, which the client sees cut short.
  const body = handle.createReadStream({ start, end });
  try {
    pipeline(body, res, () => {});
  } catch {
    // The client went while the file was being opened: pipeline throws on a response that is already closed, and
    // nothing above catches it, which would end the daemon. Destroying the stream closes the file.
    body.destroy();
  }
}

export { EXTENSION_IDS };

/**
 * A page that rebinds its own hostname to 127.0.0.1 becomes same-origin with the daemon; its
 * requests still carry that hostname in Host, so only our own names are served.
 */
function trustedHost(req: IncomingMessage, selfPort: number): boolean {
  const host = req.headers.host?.toLowerCase();
  return host === `localhost:${selfPort}` || host === `127.0.0.1:${selfPort}`;
}

/** Pages on other sites must not be able to start or delete recordings through the browser. */
function trustedOrigin(req: IncomingMessage, selfPort: number, extensions: Set<string>): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // curl, the macOS app, tests
  if (extensions.has(origin)) return true;
  return origin === `http://localhost:${selfPort}` || origin === `http://127.0.0.1:${selfPort}`;
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const store = opts.store ?? new RecordingStore();
  const log = opts.log ?? ((m: string) => console.log(`[tape] ${m}`));
  const flushMs = opts.flushMs ?? 1500;
  const agents = createAgents(opts.agents);
  const checkout = opts.checkout ?? (RELEASE ? undefined : checkoutInfo());
  const extensions = allowedExtensionOrigins();
  const extensionStoreUrl = chromeWebStoreUrl(resolveChromeWebStoreId());
  let extension = opts.extensionHash;
  if (extension === undefined) {
    try {
      extension = extensionHash();
    } catch {
      extension = undefined; // no apps/extension next to this daemon
    }
  }
  await mkdir(store.root, { recursive: true });
  const home = dirname(store.root);
  const extensionFolder = opts.extensionFolder ?? join(home, "extension");
  const models = createModels({ dir: join(home, "models"), ...opts.models, onChange: broadcastModels });
  const titleOpts = (): TitleOptions => ({
    preferredOllamaModel: settings.titleModel ?? null,
    ...opts.process?.title,
  });
  const processOpts = (): ProcessOptions => ({
    model: () => models.path("whisper"),
    vad: () => (existsSync(models.path("vad")) ? models.path("vad") : null),
    ...opts.process,
    title: titleOpts(),
    onStatus: (meta) => {
      broadcastUi(meta);
      if (meta.status === "ready") indexer.schedule(meta.id);
    },
  });
  let sweep: Promise<void> = Promise.resolve();
  let closing = false;
  const now = opts.now ?? Date.now;
  const trashRoot = opts.trashDir ?? (process.env.TAPE_HOME ? null : join(homedir(), ".Trash"));
  let settings = await loadSettings(home, async () => (await store.list()).length > 0, now());
  /** When the last retention pass ran; about once a day after that. */
  let lastRetention = 0;

  const remote = createRemote({
    home,
    store,
    log,
    changed: (id, upload) => broadcastUpload(id, upload),
    connectionChanged: (view) => broadcastServer(view),
    ...opts.remote,
  });
  const clients = new Set<ExtensionClient>();
  const sseClients = new Set<ServerResponse>();
  let activeId: string | null = null;
  /** A start between its check and activeId (store.create awaits); `closing` above also refuses new ones. */
  let starting = false;
  let activeStartedAt = 0;
  let activeScope: CaptureScope = "activeTab";
  const knownSources = new Map<string, Set<string>>(); // recording -> source ids written to meta
  const frozenEvents = new Set<string>(); // recordings whose events.jsonl is immutable
  const eventWriteChains = new Map<string, Promise<void>>(); // serialized per-recording addEvents writes
  const streamBudgets = new Map<string, StreamBudget>(); // recording -> caps on each SSE stream and WebSocket
  const stopping = new Set<string>(); // recordings mid-stop before track() takes over
  const processing = new Map<string, Promise<RecordingMeta>>();
  /** Jobs still running (ffprobe, the poster, whisper-cli); /api/health reports how many. */
  const running = new Set<Promise<RecordingMeta>>();
  let titlePull: TitlePullProgress | null = null;
  let titlePullJob: Promise<void> | null = null;
  /** Recordings with a job running; data retention leaves them alone. */
  const busy = new Map<string, number>();
  let port = opts.port ?? 0;
  let indexedTimer: ReturnType<typeof setTimeout> | null = null;
  const indexer = await createIndexer({
    home,
    store,
    log,
    embed: { ollamaUrl: opts.process?.title?.ollamaUrl, ...opts.search?.embed },
    embedder: opts.search?.embedder,
    // At most one event per 500 ms: a first pass indexes a whole library, and each event makes open searches refetch.
    onChange: () => {
      if (indexedTimer) return;
      indexedTimer = setTimeout(() => {
        indexedTimer = null;
        for (const res of sseClients) res.write("event: indexed\ndata: {}\n\n");
      }, 500);
    },
  });

  /** Records a processing job for `processed()` and counts it until it settles. */
  function track(id: string, job: Promise<RecordingMeta>): Promise<RecordingMeta> {
    processing.set(id, job);
    // A finished item goes to the Tape Server in Auto; one already sent there gets what processing changed.
    job.then((m) => remote.onReady(m)).catch(() => {});
    running.add(job);
    busy.set(id, (busy.get(id) ?? 0) + 1);
    job
      .finally(() => {
        running.delete(job);
        const left = (busy.get(id) ?? 1) - 1;
        if (left > 0) busy.set(id, left);
        else busy.delete(id);
      })
      .catch(() => {});
    return job;
  }

  function broadcastExt(msg: unknown) {
    const data = JSON.stringify(msg);
    for (const c of clients) if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
  }

  function broadcastUi(meta: RecordingMeta) {
    const data = `event: recording\ndata: ${JSON.stringify(meta)}\n\n`;
    for (const res of sseClients) res.write(data);
  }

  function broadcastTitles(status: TitleStatus) {
    const data = `event: titles\ndata: ${JSON.stringify(status)}\n\n`;
    for (const res of sseClients) res.write(data);
  }

  function broadcastRemoved(ids: string[]) {
    const data = `event: removed\ndata: ${JSON.stringify({ ids })}\n\n`;
    for (const res of sseClients) res.write(data);
  }

  function broadcastSettings(view: TapeSettings) {
    const data = `event: settings\ndata: ${JSON.stringify(view)}\n\n`;
    for (const res of sseClients) res.write(data);
  }

  function broadcastUpload(id: string, upload: UploadState | null) {
    const data = `event: upload\ndata: ${JSON.stringify({ id, upload })}\n\n`;
    for (const res of sseClients) res.write(data);
  }

  function broadcastServer(view: ServerConnection) {
    const data = `event: server\ndata: ${JSON.stringify(view)}\n\n`;
    for (const res of sseClients) res.write(data);
  }

  function broadcastModels(states: ModelState[]) {
    const data = `event: models\ndata: ${JSON.stringify(states)}\n\n`;
    for (const res of sseClients) res.write(data);
  }

  /**
   * Recordings stopped before the whisper model was on disk get their transcript once it is: after a download,
   * and at startup (the model may have come from install.sh, a copy, or a download the daemon quit after).
   * One pass at a time.
   */
  function transcribeWaiting() {
    sweep = sweep
      .then(async () => {
        if (!existsSync(models.path("whisper"))) return;
        for (const meta of await store.list()) {
          if (closing) return;
          if (meta.transcript?.status !== "waiting" || meta.id === activeId) continue;
          // Its own stop job may still be writing meta.json; let it finish, then look again.
          await processing.get(meta.id)?.catch(() => {});
          const now = await store.readMeta(meta.id).catch(() => null);
          if (now?.transcript?.status !== "waiting") continue;
          const job = track(
            meta.id,
            freezeEvents(meta.id).then(() => processRecording(store, meta.id, processOpts())),
          );
          // One recording deleted mid-pass must not stop the others, or the next pass.
          await job.catch((err: Error) => log(`transcribing ${meta.id}: ${err.message}`));
        }
      })
      .catch((err: Error) => log(`transcribing waiting recordings: ${err.message}`));
  }

  /**
   * Data retention: moves recordings past the limit to the Trash, the way Delete does. Never the running
   * recording, one that is processing, or anything before an upgraded library's grace period ends. Runs in
   * the same queue as the waiting-transcript pass, so the two never touch one recording at once.
   */
  function applyRetention(): Promise<string[]> {
    const pass = sweep.then(async () => {
      const at = now();
      if (closing || !retentionActive(settings, at)) return [];
      lastRetention = at;
      const gone: string[] = [];
      for (const meta of expired(await store.list(), settings.retentionDays, at)) {
        if (closing) break;
        if (meta.id === activeId || busy.has(meta.id)) continue;
        try {
          await trash(meta.id);
          gone.push(meta.id);
        } catch (err) {
          log(`retention: could not move ${meta.id} to the Trash: ${(err as Error).message}`);
        }
      }
      if (gone.length) {
        log(
          `retention: moved ${gone.length} recording${gone.length === 1 ? "" : "s"} older than ${settings.retentionDays} days to the Trash`,
        );
        broadcastRemoved(gone);
      }
      return gone;
    });
    sweep = pass.then(
      () => {},
      (err: Error) => log(`retention: ${err.message}`),
    );
    return pass.catch(() => []);
  }

  async function currentSettings(): Promise<TapeSettings> {
    return settingsView(settings, await store.list(), now());
  }

  function startDownload() {
    if (models.downloading()) return;
    models
      .start()
      .then(transcribeWaiting)
      .catch((err: Error) => log(`model download: ${err.message}`));
  }

  /** What the setup screen and the doctor show. Permissions are the app's to report; agents have their own endpoint. */
  async function setupReport(): Promise<SetupReport> {
    const tool = (name: string, env: string) => {
      const p = findTool(name, env);
      return { name, path: existsSync(p) ? p : null };
    };
    return {
      models: await models.states(),
      downloading: models.downloading(),
      extension: {
        connected: [...clients].map((c) => c.source).filter((s): s is CaptureSource => !!s),
        folder: existsSync(extensionFolder) ? extensionFolder : null,
        storeUrl: extensionStoreUrl,
      },
      tools: [tool("ffmpeg", "TAPE_FFMPEG"), tool("ffprobe", "TAPE_FFPROBE"), tool("whisper-cli", "TAPE_WHISPER")],
      daemon: { url: `http://localhost:${port}`, home, checkout },
    };
  }

  function health() {
    return {
      ok: true,
      recording: activeId,
      extensions: [...clients].map((c) => c.source).filter(Boolean),
      checkout,
      extension,
      // The release app replaces a bundled daemon of another version, left from before an update.
      version: pkg.version,
      // Stopped recordings still processing. The app holds an update's relaunch until this is 0, so
      // the bundle never changes under a running ffprobe, ffmpeg or whisper-cli.
      processing: running.size,
    };
  }

  /** Copy Diagnostics: the setup report, health and the log's tail, redacted (core/diagnostics.ts). */
  async function diagnostics(): Promise<string> {
    const [setup, log] = await Promise.all([setupReport(), readTail(logFile())]);
    return diagnosticsText({
      health: health(),
      setup,
      release: RELEASE,
      node: process.version,
      logPath: logFile(),
      log,
      server: remote.diagnostics(),
    });
  }

  async function freezeEvents(recordingId: string): Promise<void> {
    frozenEvents.add(recordingId);
    await (eventWriteChains.get(recordingId) ?? Promise.resolve());
    streamBudgets.delete(recordingId);
  }

  async function addEvents(recordingId: string, raw: unknown[], source?: CaptureSource) {
    if (frozenEvents.has(recordingId)) return;
    const prev = eventWriteChains.get(recordingId) ?? Promise.resolve();
    const next = prev.then(async () => {
      const meta = await store.readMeta(recordingId).catch(() => null);
      // Freeze events once finalized or probed so shared #index refs stay immutable,
      // even if a waiting transcript later triggers retranscription.
      if (!meta || meta.status === "ready" || meta.status === "failed" || meta.video) {
        frozenEvents.add(recordingId);
        streamBudgets.delete(recordingId);
        return;
      }
      let budget = streamBudgets.get(recordingId);
      if (!budget) streamBudgets.set(recordingId, (budget = new StreamBudget()));
      const events = sanitizeEvents(raw, source?.id, budget);
      await store.appendEvents(recordingId, events);
      if (source) {
        const seen = knownSources.get(recordingId) ?? new Set();
        if (!seen.has(source.id)) {
          seen.add(source.id);
          knownSources.set(recordingId, seen);
          await store.updateMeta(recordingId, (m) => {
            m.sources = [...(m.sources ?? []).filter((s) => s.id !== source.id), source];
          });
        }
      }
    });
    const tracked = next.catch(() => {});
    eventWriteChains.set(recordingId, tracked);
    try {
      await next;
    } finally {
      if (eventWriteChains.get(recordingId) === tracked) eventWriteChains.delete(recordingId);
    }
  }

  async function startRecording(body: { title?: string; startedAtMs?: number; captureScope?: string }): Promise<RecordingMeta> {
    if (closing) throw Object.assign(new Error("Tape's daemon is shutting down"), { status: 503 });
    if (activeId || starting) throw Object.assign(new Error(`Recording ${activeId ?? ""} is already running`.trim()), { status: 409 });
    const captureScope: CaptureScope = body.captureScope === "allTabs" ? "allTabs" : "activeTab";
    starting = true;
    const validStartedAt =
      typeof body.startedAtMs === "number" && Number.isFinite(body.startedAtMs) && Math.abs(body.startedAtMs) <= 8.64e15
        ? body.startedAtMs
        : Date.now();
    const meta = await store
      .create({
        startedAtMs: validStartedAt,
        title: typeof body.title === "string" ? body.title.slice(0, 200) || undefined : undefined,
        captureScope,
        host: { os: `macOS` },
      })
      .finally(() => (starting = false));
    remote.created(meta); // before any answer carries its ref: in Auto that ref is tape://r/<id> from the start
    activeId = meta.id;
    activeStartedAt = meta.startedAtMs;
    activeScope = captureScope;
    broadcastExt({ type: "start", recordingId: meta.id, startedAtMs: meta.startedAtMs, scope: captureScope });
    broadcastUi(meta);
    log(`recording ${meta.id} started`);
    return meta;
  }

  async function stopRecording(
    id: string,
    body: { startedAtMs?: number; endedAtMs?: number; width?: number; height?: number; hasAudio?: boolean; discard?: boolean },
  ): Promise<RecordingMeta> {
    stopping.add(id);
    try {
      if (activeId === id) activeId = null;
      broadcastExt({ type: "stop", recordingId: id });
      if (body.discard) {
        await trash(id);
        broadcastRemoved([id]);
        log(`recording ${id} discarded`);
        return { id, startedAtMs: 0, createdAt: "", status: "failed", error: "discarded" };
      }
      const meta = await store.updateMeta(id, (m) => {
        // The app knows the exact wall-clock time of the first video frame; prefer it.
        if (body.startedAtMs) m.startedAtMs = body.startedAtMs;
        m.endedAtMs = body.endedAtMs ?? Date.now();
        m.status = "processing";
      });
      broadcastUi(meta);
      remote.stopped(meta);
      log(`recording ${id} stopped, processing`);
      const job = track(
        id,
        (opts.flushWindow?.(id) ?? new Promise<void>((r) => setTimeout(r, flushMs)))
          .then(() => freezeEvents(id))
          .then(() => processRecording(store, id, processOpts())),
      );
      job.then((m) => {
        log(`recording ${id} ${m.status}${m.error ? `: ${m.error}` : ""} (transcript ${m.transcript?.status})`);
        // The model may have landed while this one was processing, after the download's own pass listed recordings.
        if (m.transcript?.status === "waiting") transcribeWaiting();
      });
      return meta;
    } finally {
      stopping.delete(id);
    }
  }

  const withRefs = (meta: RecordingMeta, slug = true) => {
    const upload = remote.stateOf(meta.id);
    return {
      ...meta,
      // An item sent to the Tape Server, or headed there, is named by id everywhere: a Mac's number resolves only here.
      ref: recordingRef(upload ? { ...meta, number: undefined } : meta, { slug }),
      link: recordingLink(meta.id, `http://localhost:${port}`),
      ...(upload && { upload }),
    };
  };

  const screenshots = createScreenshots({
    store,
    log,
    clients: () => clients,
    changed: broadcastUi,
    track,
    open: () => !closing,
    json,
    sendFile,
    withRefs,
    trustedOrigin: (req) => trustedOrigin(req, port, extensions),
    snapshotWaitMs: opts.snapshotWaitMs,
    created: (meta) => remote.created(meta),
    edited: (meta, files) => remote.onReady(meta, files),
  });

  async function trash(id: string) {
    // What has not reached the Tape Server yet stops going; a copy already there stays the owner's to delete there.
    if (remote.stateOf(id) && remote.stateOf(id)!.state !== "done") await remote.cancel(id).catch(() => {});
    frozenEvents.delete(id);
    knownSources.delete(id);
    streamBudgets.delete(id);
    const dir = store.dir(id);
    if (!existsSync(dir)) return;
    const target = trashRoot && existsSync(trashRoot) ? join(trashRoot, `tape-${id}`) : `${dir}.deleted-${Date.now()}`;
    await rename(dir, target);
    indexer.remove(id);
  }

  const server = createHttpServer(async (req, res) => {
    if (!trustedHost(req, port)) return json(res, 403, { error: "forbidden host" });
    const method = req.method ?? "GET";
    let path = req.url ?? "/";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      path = url.pathname;
      if (method !== "GET" && method !== "HEAD" && !trustedOrigin(req, port, extensions))
        return json(res, 403, { error: "forbidden origin" });

      if (path === "/api/health") return json(res, 200, health());
      if (path === "/api/diagnostics" && method === "GET") {
        const text = await diagnostics();
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        return res.end(text);
      }
      // How that app stops it: only an idle daemon stops, and it finishes processing first (close()).
      if (path === "/api/shutdown" && method === "POST" && opts.onShutdown) {
        if (activeId || starting) return json(res, 409, { error: "a recording is running" });
        closing = true;
        log("shutting down on request");
        json(res, 202, { ok: true });
        setImmediate(opts.onShutdown);
        return;
      }
      if (path === "/api/stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": hi\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (path === "/api/setup" && method === "GET") return json(res, 200, await setupReport());
      if (path === "/api/settings" && method === "GET") return json(res, 200, await currentSettings());
      if (path === "/api/settings" && method === "PUT") {
        const next = applyPatch(settings, await readBody(req, 64 * 1024));
        const changed = next.retentionDays !== settings.retentionDays || next.retentionStartsAt !== settings.retentionStartsAt;
        await saveSettings(home, next);
        settings = next;
        if (changed) {
          log(`retention set to ${next.retentionDays === null ? "never" : `${next.retentionDays} days`}`);
          void applyRetention(); // a shorter limit applies now, not tomorrow
        }
        const view = await currentSettings();
        broadcastSettings(view); // another open window drops the notice or shows the new choice
        return json(res, 200, view);
      }
      if (path === "/api/server" && method === "GET") return json(res, 200, remote.connection());
      if (path === "/api/server" && method === "PUT") {
        const body = (await readBody(req, 16 * 1024)) as { url?: unknown; token?: unknown; mode?: unknown };
        let view = body.url !== undefined ? await remote.connect(body) : remote.connection();
        if (body.mode !== undefined) view = await remote.setMode(body.mode);
        return json(res, 200, view);
      }
      if (path === "/api/server" && method === "DELETE") return json(res, 200, await remote.disconnect());
      if (path === "/api/server/tokens" && method === "GET") return json(res, 200, await remote.listTokens());
      if (path === "/api/server/tokens" && method === "POST") {
        const body = (await readBody(req, 16 * 1024)) as { name?: unknown };
        return json(res, 201, await remote.mintReadToken(body.name));
      }
      const tokenMatch = path.match(/^\/api\/server\/tokens\/([a-f0-9]{12})$/);
      if (tokenMatch && method === "DELETE") {
        await remote.revokeToken(tokenMatch[1]!);
        return json(res, 200, { ok: true });
      }
      if (path === "/api/models/download" && method === "POST") {
        startDownload();
        return json(res, 202, await models.states());
      }
      if (path === "/api/models/download" && method === "DELETE") {
        await models.pause();
        return json(res, 200, await models.states());
      }
      if (path === "/api/agents" && method === "GET") {
        return json(res, 200, { server: agents.server, agents: await agents.list() });
      }
      const agentMatch = path.match(/^\/api\/agents\/([a-z-]+)\/install$/);
      if (agentMatch && method === "POST") {
        const status = await agents.install(agentMatch[1]!);
        log(`registered the MCP server with ${status.name}`);
        return json(res, 200, status);
      }
      if (path === "/api/titles" && method === "GET") {
        return json(res, 200, await getTitleStatus(titleOpts(), titlePull));
      }
      if (path === "/api/titles/model" && method === "PUT") {
        const body = (await readBody(req, 16 * 1024)) as { model?: unknown };
        const raw = body.model;
        if (raw !== null && raw !== undefined && typeof raw !== "string") {
          return json(res, 400, { error: "model must be a string or null" });
        }
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        if (trimmed && !isValidOllamaModelName(trimmed)) {
          return json(res, 400, { error: `Invalid model name: ${raw}` });
        }
        const nextSettings = { ...settings };
        if (trimmed) nextSettings.titleModel = trimmed;
        else delete nextSettings.titleModel;
        await saveSettings(home, nextSettings);
        settings = nextSettings;
        log(`title model set to ${trimmed || "auto"}`);
        const status = await getTitleStatus(titleOpts(), titlePull);
        broadcastTitles(status);
        return json(res, 200, status);
      }
      if (path === "/api/titles/pull" && method === "POST") {
        const body = (await readBody(req)) as { model?: string };
        const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : RECOMMENDED_OLLAMA_MODEL;
        if (!isValidOllamaModelName(model)) return json(res, 400, { error: `Invalid model name: ${model}` });
        if (titlePullJob) return json(res, 202, await getTitleStatus(titleOpts(), titlePull));
        const current = await getTitleStatus(titleOpts());
        if (!current.ollama.running) {
          return json(res, 400, { error: `Local Ollama is not running at ${current.ollama.url}` });
        }
        titlePull = { model, status: "starting" };
        const initial: TitleStatus = { ...current, ollama: { ...current.ollama, pulling: titlePull } };
        broadcastTitles(initial);
        log(`pulling local Ollama title model: ${model}`);
        let lastBroadcast = 0;
        titlePullJob = pullOllamaModel(model, titleOpts(), (p) => {
          titlePull = p;
          const now = Date.now();
          if (now - lastBroadcast >= 150 || p.status === "success") {
            lastBroadcast = now;
            broadcastTitles({ ...current, ollama: { ...current.ollama, pulling: titlePull } });
          }
        })
          .then(async () => {
            titlePull = null;
            titlePullJob = null;
            if (settings.titleModel && settings.titleModel !== model) {
              const nextSettings = { ...settings, titleModel: model };
              await saveSettings(home, nextSettings);
              settings = nextSettings;
            }
            const next = await getTitleStatus(titleOpts(), null);
            broadcastTitles(next);
            log(`pulled local Ollama title model: ${model}`);
          })
          .catch(async (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            titlePull = { model, status: "failed", error: message };
            titlePullJob = null;
            const next = await getTitleStatus(titleOpts(), titlePull);
            broadcastTitles(next);
            log(`failed to pull Ollama model ${model}: ${message}`);
          });
        return json(res, 202, initial);
      }
      if (path === "/api/resolve" && method === "GET") {
        const rawRef = url.searchParams.get("ref") ?? "";
        try {
          const { meta, parsed } = await store.resolve(rawRef);
          return json(res, 200, {
            id: meta.id,
            ...(meta.number !== undefined && { number: meta.number }),
            ref: recordingRef(meta, { slug: true }),
            ...(parsed.atMs !== undefined && { atMs: parsed.atMs }),
            ...(parsed.toMs !== undefined && { toMs: parsed.toMs }),
            ...(parsed.eventIndex !== undefined && { eventIndex: parsed.eventIndex }),
            viewerPath: viewerPathFor(meta.id, parsed),
          });
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 400 || status === 404) return json(res, status, { error: (err as Error).message });
          log(`error GET /api/resolve: ${(err as Error).stack ?? err}`);
          return json(res, 500, { error: "Failed to resolve recording reference" });
        }
      }
      if (path === "/open" && method === "GET") {
        const rawRef = url.searchParams.get("ref") ?? "";
        try {
          const { meta, parsed } = await store.resolve(rawRef);
          res.writeHead(302, { location: viewerPathFor(meta.id, parsed), "cache-control": "no-store" });
          return res.end();
        } catch {
          const index = join(UI_DIR, "index.html");
          if (existsSync(index)) return sendFile(req, res, index);
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          return res.end(UI_MISSING);
        }
      }
      if (path === "/api/search" && method === "GET") {
        const query = (url.searchParams.get("q") ?? "").slice(0, 500);
        // The Library asks for more a page at a time, so the cap leaves room for a long list.
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit")) || 50));
        const kindParam = url.searchParams.get("kind");
        const kind = kindParam === "recording" || kindParam === "screenshot" ? kindParam : undefined;
        if (!query.trim()) return json(res, 400, { error: "q is required" });
        return json(res, 200, await indexer.search(query, { limit, kind }));
      }
      if (path === "/api/recordings" && method === "GET") {
        const all = await store.list();
        return json(
          res,
          200,
          all.map((m) => withRefs(m)),
        );
      }
      if (path === "/api/recordings" && method === "POST") {
        const meta = await startRecording((await readBody(req)) as { title?: string; startedAtMs?: number; captureScope?: string });
        return json(res, 201, {
          ...withRefs(meta, false),
          dir: store.dir(meta.id),
          videoPath: store.file(meta.id, "video.mp4"),
        });
      }

      if (await screenshots.handle(req, res, url, () => readBody(req, 1024 * 1024))) return;

      const m = path.match(/^\/api\/recordings\/([a-z0-9]+)(?:\/([a-z.]+))?$/);
      if (m) {
        const id = m[1]!;
        const sub = m[2];
        if (!(await store.exists(id))) return json(res, 404, { error: `recording ${id} not found` });
        if (!sub && method === "GET") return json(res, 200, withRefs(await store.readMeta(id)));
        if (!sub && method === "PATCH") {
          const body = (await readBody(req)) as { title?: string };
          const meta = await store.updateMeta(id, (mm) => {
            if (typeof body.title !== "string") return;
            mm.title = body.title.slice(0, 200) || undefined;
            delete mm.titleGenerated;
          });
          broadcastUi(meta);
          remote.onReady(meta, ["meta.json"]);
          indexer.schedule(id);
          return json(res, 200, withRefs(meta));
        }
        if (!sub && method === "DELETE") {
          if (activeId === id) return json(res, 409, { error: "stop the recording first" });
          await trash(id);
          broadcastRemoved([id]);
          return json(res, 200, { ok: true });
        }
        if (sub === "stop" && method === "POST") return json(res, 200, await stopRecording(id, (await readBody(req)) as never));
        // Send to the Tape Server (Send & copy ref, Retry); DELETE cancels and removes what reached it.
        if (sub === "send" && method === "POST") return json(res, 202, await remote.send(id));
        if (sub === "send" && method === "DELETE") {
          await remote.cancel(id);
          return json(res, 200, { ok: true });
        }
        if (sub === "events" && method === "POST") {
          const body = (await readBody(req)) as { events?: unknown[]; source?: CaptureSource };
          await addEvents(id, body.events ?? [], body.source);
          return json(res, 200, { ok: true });
        }
        if (sub === "process" && method === "POST") {
          if (activeId === id) return json(res, 409, { error: "stop the recording first" });
          if ((await store.readMeta(id)).kind === "screenshot") return json(res, 409, { error: "a screenshot has no video to process" });
          if (stopping.has(id) || busy.has(id)) return json(res, 202, { ok: true });
          track(
            id,
            freezeEvents(id).then(() => processRecording(store, id, processOpts())),
          );
          return json(res, 202, { ok: true });
        }
        if (sub === "title" && method === "POST") {
          const current = await store.readMeta(id);
          const [events, transcript] = await Promise.all([store.readEvents(id, current), store.readTranscript(id)]);
          const generated = await generateTitle({ transcript, language: current.transcript?.language, events }, titleOpts());
          if (!generated) return json(res, 422, { error: "Could not generate a title for this recording" });
          const meta = await store.updateMeta(id, (mm) => {
            mm.title = generated.title;
            mm.titleGenerated = true;
          });
          broadcastUi(meta);
          remote.onReady(meta, ["meta.json"]);
          indexer.schedule(id);
          return json(res, 200, { ...withRefs(meta), source: generated.source });
        }
        if (sub === "events") return json(res, 200, await store.readEvents(id));
        // What the copied ref costs an agent: get_recording's answer, in estimated tokens.
        if (sub === "tokens") return json(res, 200, { tokens: await refTokens(store, await store.readMeta(id)) });
        if (sub === "transcript") return json(res, 200, (await store.readTranscript(id)) ?? []);
        // The text on screen at each keyframe, for the viewer's search; [] without OCR.
        if (sub === "ocr") return json(res, 200, (await store.readOcr(id)) ?? []);
        if (sub === "video") return sendFile(req, res, store.file(id, "video.mp4"), "video/mp4");
        if (sub === "transcript.vtt") return sendFile(req, res, store.file(id, "transcript.vtt"));
        if (sub === "poster.jpg") return sendFile(req, res, store.file(id, "poster.jpg"));
        if (sub === "frame") {
          const meta = await store.readMeta(id);
          const ms = Number(url.searchParams.get("ms") ?? 0);
          const size = (url.searchParams.get("size") ?? "medium") as FrameSize;
          const buf = await extractFrame(store.file(id, "video.mp4"), ms, { size, durationMs: meta.durationMs });
          res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "max-age=3600" });
          return res.end(buf);
        }
        return json(res, 404, { error: "unknown endpoint" });
      }

      // UI: a single-page app; the client routes /, /connect, /setup, /doctor, /settings, /titles and /r/<id>.
      if (
        ["/", "/index.html", "/connect", "/setup", "/doctor", "/settings", "/titles"].includes(path) ||
        /^\/r\/[a-z0-9]+\/?$/.test(path)
      ) {
        const index = join(UI_DIR, "index.html");
        if (existsSync(index)) return sendFile(req, res, index);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(UI_MISSING);
      }
      if (path.startsWith("/assets/")) {
        const name = path.slice("/assets/".length);
        if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.(js|css|svg|png|ico|woff2|map)$/.test(name))
          return json(res, 404, { error: "not found" });
        return sendFile(req, res, join(UI_DIR, "assets", name));
      }
      return json(res, 404, { error: "not found" });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      if (status === 500) log(`error ${method} ${path}: ${(err as Error).stack ?? err}`);
      if (!res.headersSent) json(res, status, { error: (err as Error).message });
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const refusedOrigins = new Set<string>();
  server.on("upgrade", (req, socket, head) => {
    // Node drops its own error handler on upgrade; a client that hangs up mid-reply must not crash us.
    socket.on("error", () => socket.destroy());
    // Only our extension (or a client without an Origin, like tests) may open the socket.
    const origin = req.headers.origin;
    if (!trustedHost(req, port) || (origin && !extensions.has(origin))) {
      if (origin && !refusedOrigins.has(origin) && refusedOrigins.size < 20) {
        refusedOrigins.add(origin);
        log(`refused a socket from ${origin} (host ${req.headers.host}); only Tape's extension may connect, see TAPE_EXTENSION_IDS`);
      }
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
      return;
    }
    if (req.url !== "/ext") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  const browserApp = opts.browserApp ?? appOwningPort;
  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const appName = browserApp(req.socket.remotePort ?? 0).catch(() => undefined);
    const client: ExtensionClient = { ws, alive: true, app: appName };
    clients.add(client);
    ws.send(
      JSON.stringify({
        type: "hello",
        recordingId: activeId,
        startedAtMs: activeId ? activeStartedAt : undefined,
        scope: activeScope,
        extension,
      }),
    );
    ws.on("pong", () => (client.alive = true));
    ws.on("message", async (data) => {
      let msg: {
        type?: string;
        source?: CaptureSource;
        recordingId?: string;
        events?: unknown[];
        snapshotId?: unknown;
        tab?: unknown;
        focused?: unknown;
      };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      try {
        if (msg.type === "hello" && msg.source) {
          const source = msg.source;
          const { version, build } = source;
          client.named = (async () => {
            const reported = String(source.name).slice(0, 80);
            const app = await appName;
            client.source = {
              id: String(source.id).slice(0, 64),
              name: app ? browserLabel(app, reported).slice(0, 80) : reported,
              kind: String(source.kind ?? "chromium").slice(0, 20),
              ...(typeof version === "string" && { version: version.slice(0, 40) }),
              ...(typeof build === "string" && { build: build.slice(0, 40) }),
            };
          })();
          await client.named;
          log(`extension connected: ${client.source!.name}`);
        } else if (msg.type === "events" && msg.recordingId && Array.isArray(msg.events)) {
          await client.named;
          await addEvents(msg.recordingId, msg.events, client.source);
        } else if (msg.type === "snapshot") {
          await client.named;
          screenshots.onSnapshot(client, msg);
        }
      } catch (err) {
        log(`extension message failed: ${(err as Error).message}`);
      }
    });
    ws.on("close", () => {
      clients.delete(client);
      if (client.source) log(`extension disconnected: ${client.source.name}`);
    });
  });

  // Data retention about once a day. Checked hourly against the wall clock: a timer's clock stops while
  // the Mac sleeps, so a 24-hour timer could take days.
  const retentionTimer = setInterval(() => {
    if (now() - lastRetention >= DAY_MS - 3_600_000) void applyRetention();
    void remote.reconcile();
    // Also picks up an embedding model installed since, and OCR (#87) written next to a recording.
    indexer.reconcile();
  }, opts.retentionCheckMs ?? 3_600_000);
  retentionTimer.unref();

  // Keeps the extension's service worker awake and drops dead sockets.
  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
      if (c.ws.readyState === c.ws.OPEN)
        c.ws.send(JSON.stringify({ type: "ping", recordingId: activeId, startedAtMs: activeStartedAt, scope: activeScope }));
    }
  }, 20_000);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, opts.host ?? "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : port;
  // A JSON string, so diagnostics hide a data folder whose name has spaces or quotes whole.
  log(`listening on http://localhost:${port}  (data: ${JSON.stringify(store.root)})`);
  if (settings.retentionStartsAt && !retentionActive(settings, now()))
    log(`retention: this library predates it; nothing is cleared before ${settings.retentionStartsAt}`);
  // Before the waiting-transcript pass, so a recording about to expire is not transcribed first.
  // The queue first: a waiting transcript finished by the pass below goes on to the server too.
  await remote.start();
  void applyRetention();
  transcribeWaiting();
  indexer.reconcile();

  return {
    server,
    port,
    url: `http://localhost:${port}`,
    store,
    active: () => activeId,
    extensions: () => [...clients].map((c) => c.source).filter((s): s is CaptureSource => !!s),
    processed: async (id) => {
      // No budget of its own: on a loaded machine a job can start long after the call (the startup pass lists
      // the library first), and the caller's test timeout ends a wait for one that never starts.
      while (!processing.has(id)) {
        if (closing) throw new Error(`the daemon closed before processing ${id}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      return processing.get(id)!;
    },
    applyRetention,
    remote,
    indexed: () => indexer.idle(),
    close: async () => {
      await remote.close();
      clearInterval(heartbeat);
      clearInterval(retentionTimer);
      if (indexedTimer) clearTimeout(indexedTimer);
      closing = true; // the waiting-transcript pass stops after its current recording
      await models.pause();
      for (const c of clients) c.ws.terminate();
      for (const r of sseClients) r.end();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
      await Promise.allSettled(processing.values());
      await sweep;
      await indexer.close();
    },
  };
}
