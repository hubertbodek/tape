// Agents on the user's other machines read this library over remote MCP (Streamable HTTP, stateless).
//
// They reach a listener of its own, never the daemon's port: it answers POST /mcp to a machine's token and nothing else,
// so no viewer page, no API and no recording control is behind it. It listens on 127.0.0.1 only, and `tailscale serve`
// (tailscale.ts) gives it an address inside the user's Tailscale network. Both exist only while a machine is on the list
// and the daemon runs. What an agent reads through it is SharedStore's library: everything but a running recording.
//
// Machines live in <TAPE_HOME>/machines.json (mode 0600), each with the SHA-256 of its token, never the token.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SharedStore } from "../core/shared-store.ts";
import type { RecordingStore } from "../core/store.ts";
import type { Machine, MachineRoute, MachineSetup, MachinesView } from "../core/types.ts";
import { createServer as createMcpServer } from "../mcp/server.ts";
import { remoteAgentSetup } from "./agents.ts";
import { TailscaleError, type Tailscale } from "./tailscale.ts";

/** Next to the daemon's 47823. The same number here and in Tailscale; agents keep it in their config, so it is saved. */
export const MACHINES_PORT = 47824;
/** How many ports after the first to try when another service has it. Only before the first machine is added. */
const PORT_TRIES = 10;
const MAX_BODY = 1024 * 1024;
/** Tool calls at a time: each may run several ffmpeg, and the Mac is also recording. The rest wait their turn. */
const MAX_CALLS = 4;
/** Writes no more often than this per machine just to move its "last read" time. */
const LAST_USED_EVERY_MS = 60_000;
const CHECK_EVERY_MS = 60_000;

interface MachineRecord extends Machine {
  /** SHA-256 of the token, hex. */
  hash: string;
}

interface Saved {
  port?: number;
  scheme?: "http" | "https";
  machines: MachineRecord[];
}

export interface MachinesOptions {
  home: string;
  store: RecordingStore;
  tailscale: Tailscale;
  log: (msg: string) => void;
  /** The list or the way to this Mac changed. */
  changed: () => void;
  /** First port to try; 0 takes a free one (tests). */
  port?: number;
}

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");
const refuse = (status: number, message: string) => Object.assign(new Error(message), { status });

const view = ({ id, name, createdAt, lastUsedAt }: MachineRecord): Machine => ({
  id,
  name,
  createdAt,
  ...(lastUsedAt && { lastUsedAt }),
});

export async function createMachines(opts: MachinesOptions) {
  const file = join(opts.home, "machines.json");
  const store = new SharedStore(opts.store, opts.home);
  const { tailscale, log } = opts;
  let saved = await load();
  let listener: Server | null = null;
  let route: MachineRoute | null = null;
  let closing = false;

  async function load(): Promise<Saved> {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<Saved>;
      return { ...parsed, machines: Array.isArray(parsed.machines) ? parsed.machines : [] };
    } catch (err) {
      // A damaged list lets nobody in; the user adds the machines again.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`machines.json is unreadable: ${(err as Error).message}`);
      return { machines: [] };
    }
  }

  let writes: Promise<unknown> = Promise.resolve();
  function save(): Promise<void> {
    const data = `${JSON.stringify(saved, null, 2)}\n`;
    const run = writes.then(async () => {
      await mkdir(opts.home, { recursive: true });
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, file);
    });
    writes = run.catch(() => {});
    return run;
  }

  /** Adding, removing and checking the route change the same port, so they never overlap. */
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(job: () => Promise<T>): Promise<T> {
    const run = queue.then(job, job);
    queue = run.catch(() => {});
    return run;
  }

  // ---------- the listener ----------

  /** The machine a token belongs to; null for an unknown or removed one. Compares every hash in constant time. */
  function machineFor(req: IncomingMessage): MachineRecord | null {
    const secret = req.headers.authorization?.match(/^Bearer[ \t]+(\S+)$/i)?.[1];
    if (!secret) return null;
    const presented = Buffer.from(hashOf(secret), "hex");
    let found: MachineRecord | null = null;
    for (const m of saved.machines) {
      const stored = Buffer.from(m.hash, "hex");
      if (stored.length === presented.length && timingSafeEqual(stored, presented)) found = m;
    }
    return found;
  }

  function used(machine: MachineRecord) {
    const now = Date.now();
    if (machine.lastUsedAt && now - Date.parse(machine.lastUsedAt) < LAST_USED_EVERY_MS) return;
    machine.lastUsedAt = new Date(now).toISOString();
    void save().catch(() => {});
    opts.changed();
  }

  let calls = 0;
  const waiting: Array<() => void> = [];
  async function turn(): Promise<() => void> {
    if (calls >= MAX_CALLS) await new Promise<void>((next) => waiting.push(next));
    else calls++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = waiting.shift();
      if (next) next(); // the turn passes on, so `calls` stays
      else calls--;
    };
  }

  function answer(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    // Agents send no Origin; a web page always does, and none has business here.
    if (req.headers.origin) return answer(res, 403, "Web pages may not call Tape.");
    const machine = machineFor(req);
    if (!machine) {
      return answer(res, 401, "This machine is not on Tape's list, or was removed. Add it in Tape: Connect agent → Remote machine.", {
        "www-authenticate": 'Bearer realm="tape"',
      });
    }
    if (req.url !== "/mcp") return answer(res, 404, "Not found.");
    // Stateless: no session to stream to or end.
    if (req.method !== "POST") return answer(res, 405, "Method not allowed.", { allow: "POST" });

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) return answer(res, 413, "The request is too large.", { connection: "close" });
      chunks.push(chunk as Buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return answer(res, 400, "The request is not JSON.");
    }
    used(machine);
    const release = await turn();
    if (res.destroyed) return release(); // the agent went while it waited
    const server = createMcpServer(store, { remote: true });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      release();
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function listen(port: number): Promise<number> {
    const server = createHttpServer((req, res) => {
      handle(req, res).catch((err: Error) => {
        log(`remote MCP: ${err.message}`);
        if (!res.headersSent) answer(res, 500, "Tape could not answer.");
        else res.destroy();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    listener = server;
    return (server.address() as { port: number }).port;
  }

  async function unlisten() {
    const server = listener;
    listener = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }

  // ---------- the way here ----------

  const targetOf = (port: number) => `http://127.0.0.1:${port}`;

  /** Opens a listener and its Tailscale address on `port`. False: another service has the port, here or there. */
  async function open(port: number, scheme: "http" | "https"): Promise<boolean> {
    if (!listener) {
      try {
        port = await listen(port);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") return false;
        throw err;
      }
    }
    const current = await tailscale.target(port);
    if (current !== null && current !== targetOf(port)) {
      await unlisten();
      return false;
    }
    if (current === null) await tailscale.serve(port, scheme, targetOf(port));
    saved.port = port;
    saved.scheme = scheme;
    return true;
  }

  /** Makes this Mac reachable, or says why it is not. Cheap when it already is. */
  async function up(): Promise<MachineRoute> {
    const net = await tailscale.status();
    if (net.state !== "ready") return { state: net.state };
    try {
      if (saved.port !== undefined && saved.machines.length) {
        // The agents' configs hold this port, so it is this one or none.
        const scheme = saved.scheme ?? "https";
        if (await open(saved.port, scheme)) return { state: "ready", url: `${scheme}://${net.host}:${saved.port}/mcp` };
        return {
          state: "failed",
          error: `Another service uses port ${saved.port}, which your machines connect to. Stop it, or remove the machines and add them again.`,
        };
      }
      // Without certificates HTTP will do: Tailscale encrypts everything between the two machines.
      const scheme = net.https ? "https" : "http";
      const first = opts.port ?? MACHINES_PORT;
      for (let i = 0; i < (first === 0 ? 1 : PORT_TRIES); i++) {
        if (await open(first === 0 ? 0 : first + i, scheme)) return { state: "ready", url: `${scheme}://${net.host}:${saved.port}/mcp` };
      }
      return { state: "failed", error: `Ports ${first} to ${first + PORT_TRIES - 1} are all in use.` };
    } catch (err) {
      const link = err instanceof TailscaleError ? err.link : undefined;
      return { state: "failed", error: (err as Error).message, ...(link && { link }) };
    }
  }

  /** Takes the address away and stops listening. Never touches a port that forwards somewhere else. */
  async function down() {
    const port = listener ? (listener.address() as { port: number } | null)?.port : saved.port;
    if (port !== undefined && saved.scheme) {
      try {
        if ((await tailscale.target(port)) === targetOf(port)) await tailscale.unserve(port, saved.scheme);
      } catch (err) {
        log(`could not remove Tape's address from Tailscale: ${(err as Error).message}`);
      }
    }
    await unlisten();
    route = null;
  }

  async function check(): Promise<void> {
    if (closing || !saved.machines.length) return;
    const next = await up();
    const moved = JSON.stringify(next) !== JSON.stringify(route);
    route = next;
    if (!moved) return;
    log(
      next.state === "ready" ? `other machines read at ${next.url}` : `other machines cannot reach this Mac: ${next.error ?? next.state}`,
    );
    opts.changed();
  }

  // Tailscale may start after Tape, or be reset meanwhile. A route that works is looked at every tenth time.
  let ticks = 0;
  const timer = setInterval(() => {
    if (route?.state === "ready" && ++ticks % 10) return;
    void serial(check).catch(() => {});
  }, CHECK_EVERY_MS);
  timer.unref();

  return {
    /** Reopens the way for machines added earlier; does nothing when there are none. */
    start: () => serial(check),

    async view(): Promise<MachinesView> {
      await serial(check);
      const net = await tailscale.status();
      return {
        machines: saved.machines.map(view),
        route: saved.machines.length && route ? route : { state: net.state },
        peers: net.peers,
      };
    },

    add: (rawName: unknown): Promise<MachineSetup> =>
      serial(async () => {
        const name = typeof rawName === "string" ? rawName.trim().slice(0, 80) : "";
        if (!name) throw refuse(400, "Name the machine first.");
        if (saved.machines.some((m) => m.name.toLowerCase() === name.toLowerCase()))
          throw refuse(409, `${name} is already on the list. Remove it first to get a new token.`);
        const next = await up();
        if (next.state !== "ready" || !next.url) {
          if (!saved.machines.length) await down();
          const why = { missing: "Tailscale is not installed on this Mac.", stopped: "Tailscale is not running on this Mac." };
          throw Object.assign(refuse(409, next.error ?? why[next.state as "missing" | "stopped"]), next.link && { link: next.link });
        }
        // The shape keeps it out of diagnostics and recordings: "tape-" and 64 hex digits (sanitize.ts, diagnostics.ts).
        const secret = `tape-${randomBytes(32).toString("hex")}`;
        const record: MachineRecord = {
          id: randomBytes(6).toString("hex"),
          name,
          createdAt: new Date().toISOString(),
          hash: hashOf(secret),
        };
        saved.machines.push(record);
        try {
          await save();
        } catch (err) {
          saved.machines = saved.machines.filter((m) => m !== record);
          if (!saved.machines.length) await down();
          throw err;
        }
        route = next;
        log(`added a remote machine; ${saved.machines.length} can read`);
        opts.changed();
        return { machine: view(record), url: next.url, agents: remoteAgentSetup(next.url, secret) };
      }),

    remove: (id: string): Promise<void> => {
      // Its token stops working now, not after whatever is queued.
      const machine = saved.machines.find((m) => m.id === id);
      if (!machine) return Promise.reject(refuse(404, "That machine is not on the list."));
      saved = { ...saved, machines: saved.machines.filter((m) => m !== machine) };
      const written = save();
      return serial(async () => {
        await written;
        if (!saved.machines.length) await down();
        log(`removed a remote machine; ${saved.machines.length} can read`);
        opts.changed();
      });
    },

    /** One line for Copy Diagnostics: no names and no address. */
    diagnostics: () =>
      `Remote machines: ${saved.machines.length}${saved.machines.length ? ` (${route?.state ?? "not checked yet"}, port ${saved.port})` : ""}`,

    async close() {
      closing = true;
      clearInterval(timer);
      await serial(async () => {
        if (listener) await down();
      });
      await writes;
    },
  };
}

export type Machines = Awaited<ReturnType<typeof createMachines>>;
