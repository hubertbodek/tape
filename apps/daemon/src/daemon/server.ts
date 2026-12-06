import { createReadStream, existsSync } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { extractFrame, type FrameSize } from "../core/media.ts";
import { processRecording, type ProcessOptions } from "../core/process.ts";
import { checkoutInfo, extensionHash, type CheckoutInfo } from "../core/checkout.ts";
import { recordingLink, RecordingStore } from "../core/store.ts";
import { getTitleStatus, pullOllamaModel, RECOMMENDED_OLLAMA_MODEL } from "../core/title.ts";
import type { CapturedEvent, CaptureScope, CaptureSource, RecordingMeta, TitlePullProgress, TitleStatus } from "../core/types.ts";
import { createAgents, type AgentOptions } from "./agents.ts";
import { appOwningPort, browserLabel } from "./peer.ts";
import { sanitizeEvents } from "./sanitize.ts";

/** The built React UI (apps/ui/dist). TAPE_UI_DIR overrides it. */
const UI_DIR = process.env.TAPE_UI_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "ui", "dist");

/** Served in place of the UI when apps/ui has not been built yet. */
const UI_MISSING = `<!doctype html><meta charset="utf-8"><title>Tape</title>
<body style="font:15px -apple-system,system-ui,sans-serif;max-width:520px;margin:80px auto;padding:0 20px;color-scheme:light dark">
<h1 style="font-size:20px">The Tape UI is not built</h1>
<p>Run <code>npm run build</code> in the repo root, then reload. For development, <code>npm run dev</code> serves it with hot reload on port 5173.</p>`;

export interface DaemonOptions {
  store?: RecordingStore;
  port?: number;
  host?: string;
  process?: ProcessOptions;
  /** How long to wait after stop for the extension's last batch before processing. */
  flushMs?: number;
  log?: (msg: string) => void;
  /** Where agent configs live and how their CLIs run (tests point these at a temp home). */
  agents?: AgentOptions;
  /** Reported by /api/health; defaults to this repo's git state. */
  checkout?: CheckoutInfo;
  /** Fingerprint of the extension this checkout ships, sent in the extension's hello. */
  extensionHash?: string;
  /** Names the app behind an extension connection from its port (tests stub it). Defaults to asking macOS. */
  browserApp?: (remotePort: number) => Promise<string | undefined>;
}

interface ExtensionClient {
  ws: WebSocket;
  source?: CaptureSource;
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
  let info;
  try {
    info = await stat(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  const contentType = type ?? MIME[extname(file)] ?? "application/octet-stream";
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
    if (start >= info.size || start > end) {
      res.writeHead(416, { "content-range": `bytes */${info.size}` });
      return res.end();
    }
    res.writeHead(206, {
      "content-type": contentType,
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${info.size}`,
      "accept-ranges": "bytes",
    });
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { "content-type": contentType, "content-length": info.size, "accept-ranges": "bytes", "cache-control": "no-cache" });
  createReadStream(file).pipe(res);
}

/** Pages on other sites must not be able to start or delete recordings through the browser. */
function trustedOrigin(req: IncomingMessage, selfPort: number): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // curl, the macOS app, tests
  if (origin.startsWith("chrome-extension://")) return true;
  return origin === `http://localhost:${selfPort}` || origin === `http://127.0.0.1:${selfPort}`;
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const store = opts.store ?? new RecordingStore();
  const log = opts.log ?? ((m: string) => console.log(`[tape] ${m}`));
  const flushMs = opts.flushMs ?? 1500;
  const agents = createAgents(opts.agents);
  const checkout = opts.checkout ?? checkoutInfo();
  let extension = opts.extensionHash;
  if (extension === undefined) {
    try {
      extension = extensionHash();
    } catch {
      extension = undefined; // no apps/extension next to this daemon
    }
  }
  await mkdir(store.root, { recursive: true });

  const clients = new Set<ExtensionClient>();
  const sseClients = new Set<ServerResponse>();
  let activeId: string | null = null;
  let activeStartedAt = 0;
  let activeScope: CaptureScope = "activeTab";
  const knownSources = new Map<string, Set<string>>(); // recording -> source ids written to meta
  const processing = new Map<string, Promise<RecordingMeta>>();
  let titlePull: TitlePullProgress | null = null;
  let titlePullJob: Promise<void> | null = null;
  let port = opts.port ?? 0;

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

  async function addEvents(recordingId: string, raw: unknown[], source?: CaptureSource) {
    if (!(await store.exists(recordingId))) return;
    const events: CapturedEvent[] = sanitizeEvents(raw, source?.id);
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
  }

  async function startRecording(body: { title?: string; startedAtMs?: number; captureScope?: string }): Promise<RecordingMeta> {
    if (activeId) throw Object.assign(new Error(`Recording ${activeId} is already running`), { status: 409 });
    const captureScope: CaptureScope = body.captureScope === "allTabs" ? "allTabs" : "activeTab";
    const meta = await store.create({
      startedAtMs: body.startedAtMs ?? Date.now(),
      title: body.title,
      captureScope,
      host: { os: `macOS` },
    });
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
    if (activeId === id) activeId = null;
    broadcastExt({ type: "stop", recordingId: id });
    if (body.discard) {
      await trash(id);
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
    log(`recording ${id} stopped, processing`);
    const job = new Promise<void>((r) => setTimeout(r, flushMs)).then(() =>
      processRecording(store, id, { ...opts.process, onStatus: broadcastUi }),
    );
    processing.set(id, job);
    job.then((m) => log(`recording ${id} ${m.status}${m.error ? `: ${m.error}` : ""} (transcript ${m.transcript?.status})`));
    return meta;
  }

  async function trash(id: string) {
    const dir = store.dir(id);
    if (!existsSync(dir)) return;
    const trashDir = join(homedir(), ".Trash");
    const target = existsSync(trashDir) && !process.env.TAPE_HOME ? join(trashDir, `tape-${id}`) : `${dir}.deleted-${Date.now()}`;
    await rename(dir, target);
  }

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    try {
      if (method !== "GET" && method !== "HEAD" && !trustedOrigin(req, port)) return json(res, 403, { error: "forbidden origin" });

      if (path === "/api/health") {
        return json(res, 200, {
          ok: true,
          recording: activeId,
          extensions: [...clients].map((c) => c.source).filter(Boolean),
          checkout,
          extension,
        });
      }
      if (path === "/api/stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": hi\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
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
        return json(res, 200, await getTitleStatus(opts.process?.title, titlePull));
      }
      if (path === "/api/titles/pull" && method === "POST") {
        const body = (await readBody(req)) as { model?: string };
        const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : RECOMMENDED_OLLAMA_MODEL;
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$/.test(model)) return json(res, 400, { error: `Invalid model name: ${model}` });
        if (titlePullJob) return json(res, 202, await getTitleStatus(opts.process?.title, titlePull));
        const current = await getTitleStatus(opts.process?.title);
        if (!current.ollama.running) {
          return json(res, 400, { error: `Local Ollama is not running at ${current.ollama.url}` });
        }
        titlePull = { model, status: "starting" };
        const initial: TitleStatus = { ...current, ollama: { ...current.ollama, pulling: titlePull } };
        broadcastTitles(initial);
        log(`pulling local Ollama title model: ${model}`);
        let lastBroadcast = 0;
        titlePullJob = pullOllamaModel(model, opts.process?.title, (p) => {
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
            const next = await getTitleStatus(opts.process?.title, null);
            broadcastTitles(next);
            log(`pulled local Ollama title model: ${model}`);
          })
          .catch(async (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            titlePull = { model, status: "failed", error: message };
            titlePullJob = null;
            const next = await getTitleStatus(opts.process?.title, titlePull);
            broadcastTitles(next);
            log(`failed to pull Ollama model ${model}: ${message}`);
          });
        return json(res, 202, initial);
      }
      if (path === "/api/recordings" && method === "GET") {
        const all = await store.list();
        return json(
          res,
          200,
          all.map((m) => ({ ...m, link: recordingLink(m.id, `http://localhost:${port}`) })),
        );
      }
      if (path === "/api/recordings" && method === "POST") {
        const meta = await startRecording((await readBody(req)) as { title?: string; startedAtMs?: number; captureScope?: string });
        return json(res, 201, {
          ...meta,
          dir: store.dir(meta.id),
          videoPath: store.file(meta.id, "video.mp4"),
          link: recordingLink(meta.id, `http://localhost:${port}`),
        });
      }

      const m = path.match(/^\/api\/recordings\/([a-z0-9]+)(?:\/([a-z.]+))?$/);
      if (m) {
        const id = m[1]!;
        const sub = m[2];
        if (!(await store.exists(id))) return json(res, 404, { error: `recording ${id} not found` });
        if (!sub && method === "GET")
          return json(res, 200, { ...(await store.readMeta(id)), link: recordingLink(id, `http://localhost:${port}`) });
        if (!sub && method === "PATCH") {
          const body = (await readBody(req)) as { title?: string };
          const meta = await store.updateMeta(id, (mm) => {
            if (typeof body.title === "string") mm.title = body.title.slice(0, 200) || undefined;
          });
          broadcastUi(meta);
          return json(res, 200, meta);
        }
        if (!sub && method === "DELETE") {
          if (activeId === id) return json(res, 409, { error: "stop the recording first" });
          await trash(id);
          return json(res, 200, { ok: true });
        }
        if (sub === "stop" && method === "POST") return json(res, 200, await stopRecording(id, (await readBody(req)) as never));
        if (sub === "events" && method === "POST") {
          const body = (await readBody(req)) as { events?: unknown[]; source?: CaptureSource };
          await addEvents(id, body.events ?? [], body.source);
          return json(res, 200, { ok: true });
        }
        if (sub === "process" && method === "POST") {
          const job = processRecording(store, id, { ...opts.process, onStatus: broadcastUi });
          processing.set(id, job);
          return json(res, 202, { ok: true });
        }
        if (sub === "events") return json(res, 200, await store.readEvents(id));
        if (sub === "transcript") return json(res, 200, (await store.readTranscript(id)) ?? []);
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

      // UI: a single-page app; the client routes /, /connect, /titles and /r/<id>.
      if (path === "/" || path === "/index.html" || path === "/connect" || path === "/titles" || /^\/r\/[a-z0-9]+\/?$/.test(path)) {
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
  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (req.url !== "/ext" || (origin && !origin.startsWith("chrome-extension://"))) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  const browserApp = opts.browserApp ?? appOwningPort;
  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const client: ExtensionClient = { ws, alive: true };
    const appName = browserApp(req.socket.remotePort ?? 0).catch(() => undefined);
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
      let msg: { type?: string; source?: CaptureSource; recordingId?: string; events?: unknown[] };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      try {
        if (msg.type === "hello" && msg.source) {
          const source = msg.source;
          client.named = (async () => {
            const reported = String(source.name).slice(0, 80);
            const app = await appName;
            client.source = {
              id: String(source.id).slice(0, 64),
              name: app ? browserLabel(app, reported).slice(0, 80) : reported,
              kind: String(source.kind ?? "chromium").slice(0, 20),
            };
          })();
          await client.named;
          log(`extension connected: ${client.source!.name}`);
        } else if (msg.type === "events" && msg.recordingId && Array.isArray(msg.events)) {
          await client.named;
          await addEvents(msg.recordingId, msg.events, client.source);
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
  log(`listening on http://localhost:${port}  (data: ${store.root})`);

  return {
    server,
    port,
    url: `http://localhost:${port}`,
    store,
    active: () => activeId,
    extensions: () => [...clients].map((c) => c.source).filter((s): s is CaptureSource => !!s),
    processed: async (id) => {
      for (let i = 0; i < 100 && !processing.has(id); i++) await new Promise((r) => setTimeout(r, 50));
      const job = processing.get(id);
      if (!job) throw new Error(`no processing job for ${id}`);
      return job;
    },
    close: async () => {
      clearInterval(heartbeat);
      for (const c of clients) c.ws.terminate();
      for (const r of sseClients) r.end();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
      await Promise.allSettled(processing.values());
    },
  };
}
