// The Tape Server: one owner's recordings, sent from their Mac, read by agents on other machines over remote MCP.
//
// Every route names who may call it: anyone (health), any live token (MCP and reads), or the owner token (uploads,
// deletes, tokens). A request with an Origin header must come from an allowed origin, as the MCP transport spec asks:
// a page in a browser must not reach the server with a token the browser happens to hold. There is no web UI yet, so
// by default no origin is allowed; agents and the Mac's daemon send none.
//
// Public share links (`/s/<token>`) will be a second listener that serves only those, so this one stays private.
import { open, rm, statfs } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createMcpServer } from "@tape/daemon/mcp";
import { recordingRef } from "@tape/daemon/refs";
import { RecordingNotFoundError } from "@tape/daemon/store";
import type { RecordingMeta, ServerInfo, ServerToken, TokenKind } from "@tape/daemon/types";
import pkg from "../package.json" with { type: "json" };
import { clearExpired, DEFAULT_RETENTION_DAYS } from "./retention.ts";
import { ServerStore } from "./store.ts";
import { TokenStore } from "./tokens.ts";
import { createUploads, httpError } from "./uploads.ts";

export const DEFAULT_PORT = 47830;

export interface TapeServerOptions {
  /** Where recordings and tokens live. */
  data: string;
  port?: number;
  /** Default 0.0.0.0: other machines reach it. */
  host?: string;
  /** Origins a browser page may call from (none by default). */
  allowedOrigins?: string[];
  /** How long get_frames waits for a video still uploading. */
  videoWaitMs?: number;
  /** How long a read waits for a recording the Mac still processes (its id arrives at Stop, the rest after). */
  processingWaitMs?: number;
  /** Days a recording stays after its last file arrived; null keeps it until it is deleted. Default 14. */
  retentionDays?: number | null;
  log?: (msg: string) => void;
}

export interface TapeServer {
  server: Server;
  port: number;
  store: ServerStore;
  tokens: TokenStore;
  /** Runs a retention pass as of `now`; resolves with the ids it deleted (for tests). */
  applyRetention(now?: number): Promise<string[]>;
  close(): Promise<void>;
}

type Access = "none" | "read" | "owner";

const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".png": "image/png", ".mp4": "video/mp4" };

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, max = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw httpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw httpError(400, "the body is not JSON");
  }
}

async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, type: string): Promise<unknown> {
  let handle;
  try {
    handle = await open(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  const { size } = await handle.stat().catch(async (err: Error) => {
    await handle.close();
    throw err;
  });
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0;
  let end = size - 1;
  if (range) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      await handle.close();
      res.writeHead(416, { "content-range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}` });
  } else {
    res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes", "cache-control": "no-store" });
  }
  if (size === 0) {
    await handle.close();
    return res.end();
  }
  const body = handle.createReadStream({ start, end });
  try {
    pipeline(body, res, () => {});
  } catch {
    // The client went while the file was being opened: pipeline throws on a response that is already closed, and
    // nothing above catches it, which would end the server. Destroying the stream closes the file.
    body.destroy();
  }
}

const bearer = (req: IncomingMessage) => req.headers.authorization?.match(/^Bearer[ \t]+(\S+)$/i)?.[1];

const withRef = (m: RecordingMeta) => ({ ...m, ref: recordingRef(m) });

export async function startTapeServer(opts: TapeServerOptions): Promise<TapeServer> {
  const log = opts.log ?? ((m: string) => console.log(`[tape-server] ${m}`));
  const store = new ServerStore(opts.data);
  const tokens = await TokenStore.open(join(opts.data, "tokens.json"));
  const uploads = createUploads(store);
  const retentionDays = opts.retentionDays === undefined ? DEFAULT_RETENTION_DAYS : opts.retentionDays;
  const applyRetention = (now = Date.now()) => clearExpired(store.root, retentionDays, now, log);
  const allowedOrigins = new Set((opts.allowedOrigins ?? []).map((o) => o.replace(/\/+$/, "")));

  /** Who is calling: the live token, or the status to refuse with. */
  function authorize(req: IncomingMessage, access: Access): ServerToken | { refuse: 401 | 403; error: string } | null {
    if (access === "none") return null;
    const secret = bearer(req);
    if (!secret) return { refuse: 401, error: "a bearer token is required (Authorization: Bearer <token>)" };
    const token = tokens.check(secret);
    if (!token) return { refuse: 401, error: "this token is unknown or was revoked" };
    if (access === "owner" && token.kind !== "owner")
      return { refuse: 403, error: "this route needs the owner token; a read token only reads" };
    return token;
  }

  async function info(token: ServerToken): Promise<ServerInfo> {
    const fs = await statfs(opts.data).catch(() => null);
    return {
      name: "tape-server",
      version: pkg.version,
      ...(fs && { freeBytes: fs.bavail * fs.bsize }),
      recordings: (await store.list()).length,
      retentionDays,
      token: { name: token.name, kind: token.kind },
    };
  }

  /** One MCP server per request (stateless): the same tools as on the Mac, without save_frames. */
  async function mcp(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") {
      // Stateless: no session to stream to or end.
      return json(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, { allow: "POST" });
    }
    const body = await readJson(req);
    const server = createMcpServer(store, { remote: true, videoWaitMs: opts.videoWaitMs, processingWaitMs: opts.processingWaitMs });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<unknown> {
    const method = req.method ?? "GET";
    const path = url.pathname;
    const guard = (access: Access): ServerToken | null | false => {
      const who = authorize(req, access);
      if (who && "refuse" in who) {
        json(res, who.refuse, { error: who.error }, who.refuse === 401 ? { "www-authenticate": 'Bearer realm="tape"' } : {});
        return false;
      }
      return who;
    };

    if (path === "/api/health" && (method === "GET" || method === "HEAD"))
      return json(res, 200, { ok: true, name: "tape-server", version: pkg.version });

    if (path === "/mcp") {
      if (guard("read") === false) return;
      return mcp(req, res);
    }

    if (path === "/api/info" && method === "GET") {
      const who = guard("read");
      if (who === false) return;
      return json(res, 200, await info(who!));
    }

    if (path === "/api/tokens") {
      if (guard("owner") === false) return;
      if (method === "GET") return json(res, 200, tokens.list());
      if (method === "POST") {
        const body = (await readJson(req, 16 * 1024)) as { name?: unknown; kind?: unknown };
        const kind: TokenKind = body.kind === "owner" ? "owner" : "read";
        if (typeof body.name !== "string" || !body.name.trim()) throw httpError(400, "name the device this token is for");
        const minted = await tokens.mint(body.name, kind);
        log(`minted a ${kind} token "${minted.name}" (${minted.id})`);
        return json(res, 201, minted);
      }
    }
    const tokenMatch = path.match(/^\/api\/tokens\/([a-f0-9]{12})$/);
    if (tokenMatch && method === "DELETE") {
      if (guard("owner") === false) return;
      const result = await tokens.revoke(tokenMatch[1]!);
      if (result === "missing") return json(res, 404, { error: "no such token" });
      if (result === "last-owner") return json(res, 409, { error: "this is the only owner token; mint another before revoking it" });
      log(`revoked token ${tokenMatch[1]}`);
      return json(res, 200, { ok: true });
    }

    const upload = path.match(/^\/api\/uploads\/([a-z0-9]+)\/([A-Za-z0-9._-]+)$/);
    if (upload) {
      if (guard("owner") === false) return;
      const [, id, name] = upload as unknown as [string, string, string];
      if (method === "GET") return json(res, 200, await uploads.status(id, name));
      if (method === "PUT") return json(res, 200, await uploads.receive(id, name, url, req));
    }

    if (path === "/api/recordings" && method === "GET") {
      if (guard("read") === false) return;
      return json(res, 200, (await store.list()).map(withRef));
    }
    const rec = path.match(/^\/api\/recordings\/([a-z0-9]+)(?:\/([a-z.]+))?$/);
    if (rec) {
      const [, id, sub] = rec as unknown as [string, string, string | undefined];
      const access: Access = method === "DELETE" ? "owner" : "read";
      if (guard(access) === false) return;
      if (!(await store.exists(id).catch(() => false))) return json(res, 404, { error: `recording ${id} not found` });
      if (!sub && method === "GET") return json(res, 200, withRef(await store.readMeta(id)));
      if (!sub && method === "DELETE") {
        await rm(store.dir(id), { recursive: true, force: true });
        log(`deleted ${id}`);
        return json(res, 200, { ok: true });
      }
      if (method === "GET") {
        if (sub === "events") return json(res, 200, await store.readEvents(id));
        if (sub === "transcript") return json(res, 200, (await store.readTranscript(id)) ?? []);
        if (sub === "video") return sendFile(req, res, store.file(id, "video.mp4"), MIME[".mp4"]!);
        if (sub === "poster.jpg" || sub === "image.png")
          return sendFile(req, res, store.file(id, sub), MIME[sub.slice(sub.lastIndexOf("."))]!);
      }
      return json(res, 404, { error: "unknown endpoint" });
    }

    return json(res, 404, { error: "not found" });
  }

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://tape-server");
    try {
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.has(origin)) return json(res, 403, { error: "forbidden origin" });
      await route(req, res, url);
    } catch (err) {
      const e = err as Error & { status?: number; extra?: Record<string, unknown> };
      const status = e instanceof RecordingNotFoundError ? 404 : (e.status ?? 500);
      if (status === 500) log(`error ${req.method} ${url.pathname}: ${e.stack ?? e}`);
      if (!res.headersSent) json(res, status, { error: e.message, ...e.extra });
      else res.destroy();
    }
  });

  let port = opts.port ?? DEFAULT_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, opts.host ?? "0.0.0.0", () => resolve());
  });
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : port;
  void applyRetention();
  const retentionTimer = setInterval(() => void applyRetention(), 3_600_000);
  retentionTimer.unref();

  return {
    server,
    port,
    store,
    tokens,
    applyRetention,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(retentionTimer);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
