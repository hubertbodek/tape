// The Mac's side of a Tape Server (apps/server): the connection, and a queue that sends recordings and screenshots
// there so an agent on another machine can read them by tape://r/<id>.
//
// The daemon only ever calls out to the server; it never listens for it. Nothing leaves the Mac until the user sends
// an item (Manual), or, in Auto, until an item made after Auto was switched on is ready. The queue lives in
// <TAPE_HOME>/server/queue.json, so a daemon restart or a lost network only pauses it, and each file resumes where the
// server's copy ends (core/upload.ts has the order and the names). Stopping a recording never waits for any of it.
//
// The owner token lives in <TAPE_HOME>/server/config.json, readable only by the user; no API answer carries it.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { CHUNK_BYTES, uploadPlan, type UploadFile } from "../core/upload.ts";
import type { RecordingStore } from "../core/store.ts";
import type { RecordingMeta, ServerConnection, ServerInfo, ServerMode, ServerToken, UploadState } from "../core/types.ts";
import { remoteAgentSetup } from "./agents.ts";

interface Config {
  url: string;
  token: string;
  mode: ServerMode;
  autoSince?: string;
  info?: ServerInfo;
}

interface Entry {
  id: string;
  /** The server this entry is for: a queue survives switching servers, but only the current one's entries count. */
  server: string;
  state: UploadState["state"];
  /** Made in Auto and not ready yet (recording or processing): the queue leaves it until onReady. */
  waiting?: boolean;
  /** Files already on the server. */
  done: Partial<Record<UploadFile, true>>;
  readable: boolean;
  offline?: boolean;
  video?: { sent: number; total: number };
  error?: string;
  /** Failed attempts in a row: the wait before the next one grows with it. */
  attempts?: number;
  retryAt?: number;
}

export interface RemoteOptions {
  home: string;
  store: RecordingStore;
  log: (msg: string) => void;
  /** Tells open viewers an item's upload state changed (null: it is only on this Mac again). */
  changed: (id: string, upload: UploadState | null) => void;
  /** Tells open viewers the connection changed. */
  connectionChanged?: (view: ServerConnection) => void;
  /** Bytes per request (tests make it small, to interrupt a file halfway). */
  chunkBytes?: number;
  /** Wait before retry number `attempt` (1, 2, …). Default 2 s doubling to a minute. */
  retryDelayMs?: (attempt: number) => number;
  /** Per-request timeout. Default 2 minutes. */
  requestTimeoutMs?: number;
  /** Replaces fetch (tests cut a connection halfway). */
  fetch?: typeof fetch;
}

/** A failure the server answered with: the queue stops on it until the user retries (unlike a lost network). */
class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const isRefPart = (id: string) => `tape://r/${id}`;

export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw Object.assign(new Error("Enter the server's URL, e.g. http://my-server:47830"), { status: 400 });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw Object.assign(new Error("The server's URL starts with http:// or https://"), { status: 400 });
  if (url.username || url.password) throw Object.assign(new Error("Put the token in the token field, not in the URL"), { status: 400 });
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function createRemote(opts: RemoteOptions) {
  const dir = join(opts.home, "server");
  const configFile = join(dir, "config.json");
  const queueFile = join(dir, "queue.json");
  const chunkBytes = opts.chunkBytes ?? CHUNK_BYTES;
  const retryDelay = opts.retryDelayMs ?? ((n: number) => Math.min(60_000, 2000 * 2 ** (n - 1)));
  const timeoutMs = opts.requestTimeoutMs ?? 120_000;
  const doFetch = opts.fetch ?? fetch;
  const { store, log } = opts;

  let config: Config | null = null;
  let queue: Entry[] = [];
  let closed = false;
  let pumping: Promise<void> | null = null;
  let again = false;
  let timer: NodeJS.Timeout | undefined;
  /** The entry being sent and how to stop it. */
  let current: { id: string; abort: AbortController } | null = null;
  let writes: Promise<void> = Promise.resolve();
  let configWrites: Promise<void> = Promise.resolve();
  /** Placeholder metas on their way (stopped): the upload and a cancel wait for theirs. */
  const announcing = new Map<string, Promise<void>>();
  /** Questions to the server about what it still has. */
  const checks = new Set<Promise<void>>();

  async function writePrivate(file: string, data: string) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, data, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  }

  function persist(): Promise<void> {
    const data = JSON.stringify({ items: queue }, null, 2);
    const run = writes.then(() => writePrivate(queueFile, data));
    writes = run.catch((err: Error) => log(`server queue: could not save: ${err.message}`));
    return writes;
  }

  /** One at a time, each writing the config as it is then: a save still running must not put the token back after Disconnect. */
  function saveConfig(): Promise<void> {
    const run = configWrites.then(() =>
      config ? writePrivate(configFile, JSON.stringify(config, null, 2)) : rm(configFile, { force: true }),
    );
    configWrites = run.catch(() => {});
    return run;
  }

  const forCurrent = (e: Entry) => !!config && e.server === config.url;

  function view(e: Entry): UploadState {
    return {
      state: e.state,
      readable: e.readable,
      ref: isRefPart(e.id),
      ...(e.waiting && { waiting: true }),
      ...(e.offline && { offline: true }),
      ...(e.video && { video: e.video }),
      ...(e.error && { error: e.error }),
    };
  }

  function emit(e: Entry) {
    opts.changed(e.id, view(e));
  }

  function connection(): ServerConnection {
    if (!config) return { connected: false, mode: "manual" };
    return {
      connected: true,
      url: config.url,
      mode: config.mode,
      ...(config.autoSince && { autoSince: config.autoSince }),
      ...(config.info && { info: config.info }),
    };
  }

  async function call(path: string, init: RequestInit & { signal?: AbortSignal } = {}, cfg = config): Promise<Response> {
    if (!cfg) throw new Refused(409, "No Tape Server is connected");
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    return doFetch(`${cfg.url}${path}`, {
      ...init,
      signal,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${cfg.token}` },
    });
  }

  async function answer<T>(res: Response): Promise<T> {
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      const why = body.error ?? `HTTP ${res.status}`;
      throw new Refused(
        res.status,
        res.status === 401
          ? `The server refused the token (${why}). Check Settings → Server.`
          : `The server answered ${res.status}: ${why}`,
      );
    }
    return body;
  }

  /** Test & save: asks the server who this token is before keeping it. */
  async function connect(body: { url?: unknown; token?: unknown }): Promise<ServerConnection> {
    if (typeof body.url !== "string") throw Object.assign(new Error("Enter the server's URL"), { status: 400 });
    const url = normalizeServerUrl(body.url);
    const token = typeof body.token === "string" && body.token.trim() ? body.token.trim() : config?.url === url ? config.token : "";
    if (!token) throw Object.assign(new Error("Enter the owner token the server printed when it first started"), { status: 400 });
    const trial: Config = { url, token, mode: config?.mode ?? "manual", ...(config?.autoSince && { autoSince: config.autoSince }) };
    let info: ServerInfo;
    try {
      info = await answer<ServerInfo>(await call("/api/info", {}, trial));
    } catch (err) {
      if (err instanceof Refused) throw Object.assign(new Error(err.message), { status: 400 });
      throw Object.assign(new Error(`Cannot reach ${url}: ${causeOf(err)}`), { status: 400 });
    }
    if (info.name !== "tape-server") throw Object.assign(new Error(`${url} is not a Tape Server`), { status: 400 });
    if (info.token.kind !== "owner")
      throw Object.assign(new Error("This is a read token. Sending needs the owner token the server printed when it first started."), {
        status: 400,
      });
    config = { ...trial, info };
    await saveConfig();
    log(`connected to the Tape Server at ${url} (${info.version})`);
    opts.connectionChanged?.(connection());
    // A queue left by an earlier connection to this server goes on.
    for (const e of queue) if (forCurrent(e)) emit(e);
    kick();
    void reconcile();
    return connection();
  }

  async function setMode(mode: unknown): Promise<ServerConnection> {
    if (!config) throw Object.assign(new Error("Connect a Tape Server first"), { status: 409 });
    if (mode !== "manual" && mode !== "auto") throw Object.assign(new Error("mode is manual or auto"), { status: 400 });
    if (mode !== config.mode) {
      config = { ...config, mode };
      // Auto sends what is made from now on, never the library that was already there.
      if (mode === "auto") config.autoSince = new Date().toISOString();
      else delete config.autoSince;
      await saveConfig();
      // Manual means nothing goes until the user sends it: an item Auto was waiting on stays on this Mac.
      if (mode === "manual") for (const e of queue.filter((q) => forCurrent(q) && q.waiting)) await cancel(e.id);
      log(`Tape Server mode: ${mode}`);
      opts.connectionChanged?.(connection());
    }
    return connection();
  }

  /** Forgets the server: its token, and what was still waiting to go there. */
  async function disconnect(): Promise<ServerConnection> {
    if (!config) return connection();
    const url = config.url;
    current?.abort.abort();
    const dropped = queue.filter((e) => e.server === url);
    queue = queue.filter((e) => e.server !== url);
    config = null;
    await Promise.all([saveConfig(), persist()]);
    for (const e of dropped) opts.changed(e.id, null);
    log(`disconnected from the Tape Server at ${url}`);
    opts.connectionChanged?.(connection());
    return connection();
  }

  /**
   * Asks the server what it still has. A copy it no longer keeps (its retention, or a delete there) is only on this
   * Mac again, so the page offers Send & copy ref instead of a ref that answers "not found". Never throws: a server
   * that cannot be reached is asked again later.
   */
  function reconcile(): Promise<void> {
    const run = (async () => {
      if (!config || closed) return;
      const { url } = config;
      const sent = queue.filter((e) => forCurrent(e) && e.state === "done");
      const info = await answer<ServerInfo>(await call("/api/info"));
      const there = sent.length ? await answer<RecordingMeta[]>(await call("/api/recordings")) : [];
      if (closed || config?.url !== url) return;
      config = { ...config, info };
      await saveConfig();
      opts.connectionChanged?.(connection());
      const ids = new Set(there.map((m) => m.id));
      // One sent again while the server answered is no longer "done": it stays in the queue.
      const gone = sent.filter((e) => e.state === "done" && queue.includes(e) && !ids.has(e.id));
      if (!gone.length) return;
      queue = queue.filter((e) => !gone.includes(e));
      await persist();
      for (const e of gone) opts.changed(e.id, null);
      log(`server: ${gone.length} sent item${gone.length === 1 ? " is" : "s are"} no longer there`);
    })().catch(() => {});
    checks.add(run);
    void run.then(() => checks.delete(run));
    return run;
  }

  function stateOf(id: string): UploadState | undefined {
    const e = queue.find((q) => q.id === id && forCurrent(q));
    return e && view(e);
  }

  function entryFor(id: string): Entry | undefined {
    return queue.find((q) => q.id === id && forCurrent(q));
  }

  /** Sends an item (Send & copy ref, Retry). An item already there sends only `resend` again. */
  async function send(id: string, resend?: readonly UploadFile[]): Promise<UploadState> {
    if (!config) throw Object.assign(new Error("Connect a Tape Server in Settings first"), { status: 409 });
    const meta = await store.readMeta(id);
    if (meta.status !== "ready") throw Object.assign(new Error("Send it once it is ready"), { status: 409 });
    let e = entryFor(id);
    if (!e) {
      e = { id, server: config.url, state: "queued", done: {}, readable: false };
      queue.push(e);
    } else {
      // Retry keeps what already arrived; a change sends its files again.
      for (const name of resend ?? []) delete e.done[name];
      if (e.state === "done" && !resend) return view(e);
      delete e.waiting;
      e.state = "queued";
      delete e.error;
      delete e.retryAt;
      e.attempts = 0;
    }
    await persist();
    emit(e);
    kick();
    return view(e);
  }

  /** Stops sending an item and removes what reached the server; it is only on this Mac again. */
  async function cancel(id: string): Promise<void> {
    const e = entryFor(id);
    if (!e) return;
    if (current?.id === id) current.abort.abort();
    queue = queue.filter((q) => q !== e);
    await persist();
    opts.changed(id, null);
    if (e.state !== "done") {
      await announcing.get(id); // a placeholder still on its way must not land after the delete
      await call(`/api/recordings/${id}`, { method: "DELETE" }).catch(() => {});
    }
  }

  /**
   * An item was just made. In Auto it is headed for the server from this moment, so its ref is tape://r/<id>
   * already: the ref Tape.app copies at Stop is the one the agent on the other machine resolves. It waits in the
   * queue until it is ready (onReady).
   */
  function created(meta: Pick<RecordingMeta, "id">) {
    if (!config || config.mode !== "auto" || entryFor(meta.id)) return;
    const e: Entry = { id: meta.id, server: config.url, state: "queued", waiting: true, done: {}, readable: false };
    queue.push(e);
    void persist();
    emit(e);
  }

  /**
   * A recording stopped and is processing. The server learns its id now (meta.json as it stands, nothing else), so
   * an agent given the ref before the upload starts is told to wait instead of "not found". Never awaited by Stop.
   */
  function stopped(meta: Pick<RecordingMeta, "id">) {
    const e = entryFor(meta.id);
    if (!e?.waiting) return;
    const run = sendFile(e, "meta.json", AbortSignal.timeout(15_000))
      .catch((err) => log(`server: could not announce ${meta.id} (${causeOf(err)}); it goes with the upload`))
      .finally(() => announcing.delete(meta.id));
    announcing.set(meta.id, run);
  }

  /**
   * A recording or screenshot became ready, or changed after it was sent. Auto sends a new one; an item already on
   * the server gets the files that changed (a waiting transcript, an edited picture, a new title).
   */
  function onReady(meta: RecordingMeta, changed?: readonly UploadFile[]) {
    if (!config) return;
    const e = entryFor(meta.id);
    if (meta.status !== "ready") {
      // Processing failed: nothing will be sent, so the server forgets the id it was told to expect.
      if (e?.waiting && meta.status === "failed") void cancel(meta.id);
      return;
    }
    if (e) {
      const files = changed ?? uploadPlan(meta).filter((f) => f !== "video.mp4");
      const resend = async () => {
        // Only a copy that is still there is updated: a rename must not bring back one the server has cleared.
        if (e.state === "done") await reconcile();
        if (entryFor(meta.id) === e) await send(meta.id, files);
      };
      const run = resend().catch((err: Error) => log(`server: could not queue ${meta.id}: ${err.message}`));
      checks.add(run);
      void run.then(() => checks.delete(run));
      return;
    }
    // No entry: it was made in Manual, before Auto was switched on, or the user kept it on this Mac. Nothing goes.
  }

  function kick() {
    if (closed || !config) return;
    if (pumping) {
      again = true;
      return;
    }
    clearTimeout(timer);
    pumping = pump().finally(() => {
      pumping = null;
      if (again) {
        again = false;
        kick();
      } else schedule();
    });
  }

  /** Wakes the queue for the next retry. */
  function schedule() {
    clearTimeout(timer);
    const waits = queue.filter((e) => forCurrent(e) && e.state === "queued" && e.retryAt).map((e) => e.retryAt!);
    if (!waits.length || closed) return;
    timer = setTimeout(kick, Math.max(0, Math.min(...waits) - Date.now()));
    timer.unref();
  }

  async function pump() {
    for (;;) {
      if (closed || !config) return;
      const now = Date.now();
      const next = queue.find(
        (e) => forCurrent(e) && !e.waiting && (e.state === "queued" || e.state === "uploading") && (e.retryAt ?? 0) <= now,
      );
      if (!next) return;
      await runOne(next);
    }
  }

  async function runOne(e: Entry) {
    const abort = new AbortController();
    current = { id: e.id, abort };
    try {
      await announcing.get(e.id); // the placeholder meta lands before the files, never after the real meta
      let meta: RecordingMeta;
      try {
        meta = await store.readMeta(e.id);
      } catch {
        // Deleted on this Mac before it went: nothing left to send.
        queue = queue.filter((q) => q !== e);
        await persist();
        return;
      }
      e.state = "uploading";
      await persist();
      emit(e);
      // A long pause can outlast the server's retention, which clears half-sent copies too: then all of it goes again.
      if (!e.readable || !(await onServer(e.id, abort.signal))) {
        e.done = {};
        e.readable = false;
      }
      for (const name of uploadPlan(meta)) {
        if (e.done[name]) continue;
        await sendFile(e, name, abort.signal);
        e.done[name] = true;
        if (name === "meta.json") e.readable = true;
        if (e.offline || e.attempts) {
          delete e.offline;
          e.attempts = 0;
        }
        await persist();
        emit(e);
      }
      e.state = "done";
      delete e.retryAt;
      await persist();
      emit(e);
      log(`server: ${e.id} is on the server`);
    } catch (err) {
      if (abort.signal.aborted && !queue.includes(e)) return; // cancelled, or disconnected
      if (closed) return; // the daemon stops; the queue goes on at the next start
      if (err instanceof Refused) {
        e.state = "failed";
        e.error = err.message;
        delete e.offline;
        log(`server: ${e.id} failed: ${err.message}`);
      } else {
        e.attempts = (e.attempts ?? 0) + 1;
        e.state = "queued";
        e.offline = true;
        e.retryAt = Date.now() + retryDelay(e.attempts);
        log(`server: ${e.id} paused, ${causeOf(err)}; trying again in ${Math.round(retryDelay(e.attempts) / 1000)} s`);
      }
      await persist();
      emit(e);
    } finally {
      if (current?.abort === abort) current = null;
    }
  }

  async function onServer(id: string, signal: AbortSignal): Promise<boolean> {
    const res = await call(`/api/recordings/${id}`, { signal });
    if (res.status === 404) return false;
    await answer(res);
    return true;
  }

  /** The bytes of one file as they go: meta.json is read once, so it does not change under its own digest. */
  async function source(
    id: string,
    name: UploadFile,
  ): Promise<{ size: number; sha256: string; read: (at: number, len: number) => Promise<Buffer> } | null> {
    const file = store.file(id, name);
    if (name === "meta.json") {
      const meta = JSON.parse(await readFile(file, "utf8")) as RecordingMeta;
      // The server names recordings by id: the Mac's number would mean another recording in another library.
      delete meta.number;
      const buf = Buffer.from(JSON.stringify(meta, null, 2));
      return {
        size: buf.length,
        sha256: createHash("sha256").update(buf).digest("hex"),
        read: async (at, len) => buf.subarray(at, at + len),
      };
    }
    const info = await stat(file).catch(() => null);
    if (!info) return null;
    const hash = createHash("sha256");
    await pipeline(createReadStream(file), hash);
    return {
      size: info.size,
      sha256: hash.digest("hex"),
      read: async (at, len) => {
        const fh = await open(file, "r");
        try {
          const buf = Buffer.alloc(Math.min(len, info.size - at));
          const { bytesRead } = await fh.read(buf, 0, buf.length, at);
          return buf.subarray(0, bytesRead);
        } finally {
          await fh.close();
        }
      },
    };
  }

  async function sendFile(e: Entry, name: UploadFile, signal: AbortSignal) {
    const src = await source(e.id, name);
    if (!src) return; // optional files (no transcript, no OCR) are simply absent
    const path = `/api/uploads/${e.id}/${name}`;
    const status = await answer<{ received: number; total?: number; sha256?: string }>(await call(path, { signal }));
    // Resume only the same bytes: a file that changed since (an edited picture) starts again.
    let offset = status.total === src.size && status.sha256 === src.sha256 ? status.received : 0;
    let restarted = false;
    const progress = () => {
      if (name !== "video.mp4") return;
      e.video = { sent: offset, total: src.size };
      emit(e);
    };
    progress();
    for (;;) {
      const body = await src.read(offset, chunkBytes);
      const res = await call(`${path}?offset=${offset}`, {
        method: "PUT",
        signal,
        body: new Uint8Array(body),
        headers: { "content-type": "application/octet-stream", "x-tape-total": String(src.size), "x-tape-sha256": src.sha256 },
      });
      if (res.status === 409 || (res.status === 422 && !restarted)) {
        // The server has another amount than this side thought (a chunk that landed before its answer was lost), or
        // the bytes did not add up: go on from what it has.
        const got = (await res.json().catch(() => ({}))) as { received?: number };
        if (res.status === 422) restarted = true;
        offset = typeof got.received === "number" ? got.received : 0;
        continue;
      }
      const done = await answer<{ received: number; complete: boolean }>(res);
      offset = done.received;
      progress();
      if (done.complete) return;
      if (signal.aborted) throw signal.reason;
      // Persist progress now and then, so the viewer after a restart shows where the video stands.
      if (name === "video.mp4") void persist();
    }
  }

  async function mintReadToken(name: unknown) {
    if (!config) throw Object.assign(new Error("Connect a Tape Server in Settings first"), { status: 409 });
    if (typeof name !== "string" || !name.trim()) throw Object.assign(new Error("Name the machine this token is for"), { status: 400 });
    const minted = await answer<ServerToken & { secret: string }>(
      await call("/api/tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim().slice(0, 80), kind: "read" }),
      }),
    ).catch(rethrowAs400);
    log(`minted a read token "${minted.name}" for another machine`);
    return remoteAgentSetup(config.url, minted);
  }

  async function listTokens(): Promise<ServerToken[]> {
    if (!config) return [];
    return answer<ServerToken[]>(await call("/api/tokens")).catch(rethrowAs400);
  }

  async function revokeToken(id: string): Promise<void> {
    await answer(await call(`/api/tokens/${encodeURIComponent(id)}`, { method: "DELETE" })).catch(rethrowAs400);
    log(`revoked token ${id} on the Tape Server`);
  }

  /** One line for Copy Diagnostics: never the token. */
  function diagnostics(): string {
    if (!config) return "Tape Server: not connected";
    const mine = queue.filter(forCurrent);
    const n = (s: UploadState["state"]) => mine.filter((e) => e.state === s).length;
    const offline = mine.some((e) => e.offline) ? ", offline" : "";
    return `Tape Server: ${config.url} (${config.mode}${config.info ? `, server ${config.info.version}` : ""}), ${n("queued") + n("uploading")} to send, ${n("failed")} failed, ${n("done")} sent${offline}`;
  }

  /** Loads the connection and the queue, and goes on with what a previous run left. */
  async function start() {
    try {
      config = JSON.parse(await readFile(configFile, "utf8")) as Config;
    } catch {
      config = null;
    }
    try {
      const saved = JSON.parse(await readFile(queueFile, "utf8")) as { items?: Entry[] };
      queue = Array.isArray(saved.items) ? saved.items : [];
    } catch {
      queue = [];
    }
    // An upload cut by the restart goes on now, not after a backoff it never earned.
    for (const e of queue) if (e.state === "uploading") e.state = "queued";
    // What Auto was waiting on when the daemon stopped: ready by now goes, gone or failed is dropped, and the rest
    // waits on for the processing pass that follows.
    for (const e of queue.filter((q) => q.waiting)) {
      const meta = await store.readMeta(e.id).catch(() => null);
      if (meta?.status === "ready") delete e.waiting;
      else if (!meta || meta.status === "failed") {
        queue = queue.filter((q) => q !== e);
        if (forCurrent(e)) void call(`/api/recordings/${e.id}`, { method: "DELETE" }).catch(() => {});
      }
    }
    const waiting = queue.filter((e) => forCurrent(e) && e.state === "queued").length;
    if (config) log(`Tape Server ${config.url} (${config.mode})${waiting ? `: ${waiting} to send` : ""}`);
    kick();
    void reconcile();
  }

  async function close() {
    closed = true;
    clearTimeout(timer);
    current?.abort.abort();
    await pumping?.catch(() => {});
    await writes;
  }

  /** For tests: resolves once nothing is being sent or waits to be retried. */
  async function idle(): Promise<void> {
    for (;;) {
      await pumping?.catch(() => {});
      await Promise.all([...announcing.values(), ...checks]);
      if (!pumping && !queue.some((e) => forCurrent(e) && !e.waiting && (e.state === "uploading" || (e.state === "queued" && !e.retryAt))))
        return;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  return {
    start,
    close,
    idle,
    connection,
    connect,
    setMode,
    disconnect,
    stateOf,
    reconcile,
    send,
    cancel,
    created,
    stopped,
    onReady,
    mintReadToken,
    listTokens,
    revokeToken,
    diagnostics,
  };
}

export type Remote = ReturnType<typeof createRemote>;

function causeOf(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  if (e?.name === "TimeoutError") return "the server did not answer in time";
  return e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
}

function rethrowAs400(err: unknown): never {
  if (err instanceof Refused) throw Object.assign(new Error(err.message), { status: 400 });
  throw Object.assign(new Error(`Cannot reach the Tape Server: ${causeOf(err)}`), { status: 502 });
}
