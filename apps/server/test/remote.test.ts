// A Mac and its Tape Server, end to end: a daemon on one temp library sends to a server on another, and an agent reads
// the server over remote MCP with a read token. Everything goes through the real HTTP APIs: the daemon's (as the viewer
// and Tape.app call it), the server's uploads (as the daemon's queue sends them) and /mcp (as an agent calls it).
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, readFile, readdir, stat, utimes } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { RecordingStore } from "@tape/daemon/store";
import type { IndexedEvent, RecordingMeta, ServerConnection, UploadState } from "@tape/daemon/types";
import { startDaemon, type Daemon, type DaemonOptions } from "@tape/daemon/daemon";
import { createServer as createLocalMcp } from "@tape/daemon/mcp";
import { sampleEvents, silentVideo, solidPng, tempHome } from "../../daemon/test/helpers.ts";
import { parseRetentionDays } from "../src/retention.ts";
import { startTapeServer, type TapeServer } from "../src/server.ts";

type ToolResult = { content: Array<{ type: string; text?: string; data?: string }>; isError?: boolean };
type Rec = RecordingMeta & { ref: string; upload?: UploadState };

const sha = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** No budget of its own: the test's timeout ends a wait for something that never happens. */
const until = async (cond: () => boolean | Promise<boolean>) => {
  while (!(await cond())) await sleep(20);
};

/**
 * A fetch for the daemon's queue that the test steers: `hold` keeps video chunks waiting until released, and
 * `cutAfter` drops the connection after that many video chunks went through (once).
 */
function steeredFetch() {
  let release: () => void = () => {};
  let gate: Promise<void> | null = null;
  const state = { videoChunks: 0, videoBytes: 0, cutAfter: Infinity, cut: 0 };
  const steered: typeof fetch = async (input, init) => {
    const url = String(input);
    const video = /\/api\/uploads\/[a-z0-9]+\/video\.mp4\?offset=/.test(url) && init?.method === "PUT";
    if (video) {
      if (gate) await gate;
      if (state.videoChunks >= state.cutAfter) {
        state.cutAfter = Infinity;
        state.cut++;
        throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      }
      state.videoChunks++;
      state.videoBytes += (init!.body as Uint8Array).length;
    }
    return fetch(input, init);
  };
  return {
    fetch: steered,
    state,
    hold() {
      gate = new Promise((r) => (release = r));
    },
    release() {
      gate = null;
      release();
    },
  };
}

describe("Tape Server: record on the Mac, read from another machine", () => {
  let server: TapeServer;
  let daemon: Daemon;
  let home: string;
  let owner: string;
  let read: string;
  let readId: string;
  const net = steeredFetch();
  let processingGate: Promise<void> | null = null;
  const daemonOpts = (h: string): DaemonOptions => ({
    store: new RecordingStore(h),
    port: 0,
    process: { transcribe: false, screen: false, title: { enabled: false } },
    flushMs: 50,
    // A test holds a recording in "processing" by setting `processingGate` before it stops it.
    flushWindow: async () => {
      await (processingGate ?? sleep(50));
    },
    log: () => {},
    // Small chunks, so a test can cut a file halfway; quick retries.
    remote: { chunkBytes: 64 * 1024, retryDelayMs: () => 100, fetch: net.fetch },
  });

  beforeAll(async () => {
    server = await startTapeServer({
      data: await tempHome(),
      port: 0,
      host: "127.0.0.1",
      videoWaitMs: 300,
      processingWaitMs: 300,
      log: () => {},
    });
    owner = (await server.tokens.mint("Owner", "owner")).secret;
    const minted = await server.tokens.mint("Linux box", "read");
    read = minted.secret;
    readId = minted.id;
    home = await tempHome();
    daemon = await startDaemon(daemonOpts(home));
  });
  // A test that fails while video chunks wait must not leave them waiting for the next one.
  afterEach(() => net.release());
  afterAll(async () => {
    net.release();
    await daemon?.close();
    await server?.close();
  });

  const serverUrl = () => `http://127.0.0.1:${server.port}`;
  const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${daemon.url}${path}`, init);
    const body = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} → ${res.status} ${body.error}`);
    return body;
  };
  const put = (path: string, body: unknown) =>
    api<ServerConnection>(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  /** A ready recording made the way Tape.app makes one: start, the extension's events, the video, stop. */
  async function record(title: string): Promise<Rec> {
    const started = await api<Rec & { videoPath: string }>("/api/recordings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, startedAtMs: Date.now() }),
    });
    await api(`/api/recordings/${started.id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: sampleEvents(started.startedAtMs), source: { id: "ext1", name: "Chromium", kind: "chromium" } }),
    });
    await copyFile(silentVideo(), started.videoPath);
    await api(`/api/recordings/${started.id}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ startedAtMs: started.startedAtMs }),
    });
    const ready = await daemon.processed(started.id);
    expect(ready.status, ready.error).toBe("ready");
    return api<Rec>(`/api/recordings/${started.id}`);
  }

  const upload = async (id: string) => (await api<Rec>(`/api/recordings/${id}`)).upload;

  async function agent(token = read): Promise<Client> {
    const client = new Client({ name: "remote-agent", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${serverUrl()}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    );
    return client;
  }
  const call = (client: Client, name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }) as Promise<ToolResult>;

  it("connects with the owner token and refuses a read token for sending", async () => {
    await expect(put("/api/server", { url: serverUrl(), token: read })).rejects.toThrow(/read token/);
    await expect(put("/api/server", { url: serverUrl(), token: "tape-nope" })).rejects.toThrow(/refused the token/);
    const view = await put("/api/server", { url: `${serverUrl()}/`, token: owner });
    expect(view).toMatchObject({
      connected: true,
      url: serverUrl(),
      mode: "manual",
      info: { name: "tape-server", recordings: 0, retentionDays: 14 },
    });
    expect(view.info?.freeBytes).toBeGreaterThan(0);
    // The token is in a file only the user reads, and in no answer.
    const configFile = join(home, "server", "config.json");
    expect(JSON.parse(await readFile(configFile, "utf8")).token).toBe(owner);
    const { mode } = await import("node:fs").then((fs) => fs.statSync(configFile));
    expect(mode & 0o777).toBe(0o600);
    expect(JSON.stringify(await api("/api/server"))).not.toContain(owner);
    expect(await (await fetch(`${daemon.url}/api/diagnostics`)).text()).not.toContain(owner);
  });

  it("Manual sends nothing by itself", async () => {
    const rec = await record("Kept on the Mac");
    await sleep(300);
    expect(rec.upload).toBeUndefined();
    expect(await server.store.list()).toEqual([]);
  });

  it("an agent reads events and network by tape://r/<id>#N before the video arrives, and frames after", async () => {
    const rec = await record("Save button fails");
    net.hold();
    const sent = await api<UploadState>(`/api/recordings/${rec.id}/send`, { method: "POST" });
    expect(sent.ref).toBe(`tape://r/${rec.id}`);
    await until(async () => (await upload(rec.id))?.readable === true);
    expect((await upload(rec.id))?.state).toBe("uploading");

    // The index of the failed POST, as the Mac's own MCP numbers it.
    const local = new Client({ name: "local", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([createLocalMcp(daemon.store).connect(a), local.connect(b)]);
    const events = await api<IndexedEvent[]>(`/api/recordings/${rec.id}/events`);
    const failed = events.find((e) => e.kind === "network" && e.status === 500)!;
    const localNetwork = await call(local, "get_network", { recording: `tape://${rec.number}#${failed.index}` });

    const remote = await agent();
    const overview = await call(remote, "get_recording", { recording: `tape://r/${rec.id}` });
    expect(overview.isError).toBeFalsy();
    expect(overview.content[0]!.text).toContain("Save button fails");
    expect(overview.content[0]!.text).toContain(`tape://r/${rec.id}`);
    expect(overview.content[0]!.text).toContain("video still uploading");
    expect(overview.content[0]!.text).not.toContain(`tape://${rec.number}`);

    const network = await call(remote, "get_network", { recording: `tape://r/${rec.id}#${failed.index}` });
    expect(network.isError).toBeFalsy();
    expect(network.content[0]!.text).toMatch(/POST \S+\/api\/settings → 500/);
    expect(network.content[0]!.text).toContain("db timeout");
    // #N names the same event on both sides.
    expect(network.content[0]!.text).toBe(localNetwork.content[0]!.text);

    const early = await call(remote, "get_frames", { recording: `tape://r/${rec.id}`, mode: "at", at: [1000] });
    expect(early.isError).toBe(true);
    expect(early.content[0]!.text).toMatch(/video of this recording has not arrived/);

    net.release();
    await until(async () => (await upload(rec.id))?.state === "done");
    const frames = await call(remote, "get_frames", { recording: `tape://r/${rec.id}`, mode: "at", at: [1000] });
    expect(frames.isError).toBeFalsy();
    expect(frames.content.some((c) => c.type === "image")).toBe(true);
    expect(await sha(server.store.file(rec.id, "video.mp4"))).toBe(await sha(daemon.store.file(rec.id, "video.mp4")));
    expect(await sha(server.store.file(rec.id, "events.jsonl"))).toBe(await sha(daemon.store.file(rec.id, "events.jsonl")));
    // The server keeps no Mac number.
    expect((await server.store.readMeta(rec.id)).number).toBeUndefined();
    expect(await upload(rec.id)).toMatchObject({ state: "done", readable: true, ref: `tape://r/${rec.id}` });

    // tape://latest and list_recordings work on the server, with tape://r/<id> refs.
    const latest = await call(remote, "get_recording", { recording: "tape://latest" });
    expect(latest.content[0]!.text).toContain(`tape://r/${rec.id}`);
    const list = await call(remote, "list_recordings", {});
    expect(list.content[0]!.text).toContain(`tape://r/${rec.id}`);
    await Promise.all([remote.close(), local.close()]);
  });

  it("a client that drops a download halfway into the request takes neither the server nor the Mac's daemon down", async () => {
    const [rec] = await server.store.list();
    // The request arrives, then the connection is reset while the file is being opened.
    const drop = (port: number, path: string) =>
      new Promise<void>((done) => {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${read}\r\n\r\n`, () => {
            socket.resetAndDestroy();
            done();
          });
        });
        socket.on("error", () => done());
      });
    const daemonPort = Number(new URL(daemon.url).port);
    for (let i = 0; i < 150; i++) {
      await drop(server.port, `/api/recordings/${rec!.id}/video`);
      await drop(daemonPort, `/api/recordings/${rec!.id}/video`);
    }
    await sleep(200);
    expect((await fetch(`${serverUrl()}/api/health`)).ok).toBe(true);
    expect((await fetch(`${daemon.url}/api/health`)).ok).toBe(true);
  });

  it("refuses a Mac number, and has no save_frames", async () => {
    const remote = await agent();
    const tools = (await remote.listTools()).tools.map((t) => t.name);
    expect(tools).not.toContain("save_frames");
    expect(tools).toEqual(
      expect.arrayContaining(["get_recording", "get_frames", "get_network", "get_console", "get_events", "list_recordings"]),
    );
    const numbered = await call(remote, "get_recording", { recording: "tape://42" });
    expect(numbered.isError).toBe(true);
    expect(numbered.content[0]!.text).toMatch(/tape:\/\/42 is a number from one Mac's library.*tape:\/\/r\/<id>/);
    expect(remote.getInstructions()).toContain("tape://r/<id>");
    await remote.close();
  });

  it("refuses a request without a token, with a revoked token, and a read token on an owner route", async () => {
    const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const none = await fetch(`${serverUrl()}/mcp`, { method: "POST", headers, body: mcpBody });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect((await fetch(`${serverUrl()}/api/recordings`)).status).toBe(401);

    // A read token on owner routes: uploads, deletes, tokens.
    const asRead = { authorization: `Bearer ${read}` };
    expect((await fetch(`${serverUrl()}/api/uploads/abcdefgh12/meta.json`, { headers: asRead })).status).toBe(403);
    expect((await fetch(`${serverUrl()}/api/tokens`, { headers: asRead })).status).toBe(403);
    expect((await fetch(`${serverUrl()}/api/recordings/abcdefgh12`, { method: "DELETE", headers: asRead })).status).toBe(403);
    // A browser page cannot call it, token or not.
    const page = await fetch(`${serverUrl()}/mcp`, {
      method: "POST",
      headers: { ...headers, ...asRead, origin: "https://evil.example" },
      body: mcpBody,
    });
    expect(page.status).toBe(403);

    // Revoked through the daemon, as Connect Agent does.
    const minted = await server.tokens.mint("Old laptop", "read");
    const works = await fetch(`${serverUrl()}/mcp`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${minted.secret}` },
      body: mcpBody,
    });
    expect(works.status).toBe(200);
    await api(`/api/server/tokens/${minted.id}`, { method: "DELETE" });
    const revoked = await fetch(`${serverUrl()}/mcp`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${minted.secret}` },
      body: mcpBody,
    });
    expect(revoked.status).toBe(401);
    expect(readId).toMatch(/^[a-f0-9]{12}$/);
  });

  it("an upload cut halfway resumes where the server's copy ends and arrives byte-identical", async () => {
    const rec = await record("Cut halfway");
    const before = { chunks: net.state.videoChunks, bytes: net.state.videoBytes, cut: net.state.cut };
    net.state.cutAfter = before.chunks + 3;
    await api(`/api/recordings/${rec.id}/send`, { method: "POST" });
    await until(async () => (await upload(rec.id))?.state === "done");
    expect(net.state.cut).toBe(before.cut + 1);
    const size = (await readFile(daemon.store.file(rec.id, "video.mp4"))).length;
    // Resumed, not restarted: what went up is the file once, not once plus the three chunks before the cut.
    expect(net.state.videoBytes - before.bytes).toBe(size);
    expect(await sha(server.store.file(rec.id, "video.mp4"))).toBe(await sha(daemon.store.file(rec.id, "video.mp4")));
  });

  it("a daemon restarted mid-queue finishes the queue", async () => {
    const first = await record("Queued one");
    const second = await record("Queued two");
    net.hold();
    await api(`/api/recordings/${first.id}/send`, { method: "POST" });
    await api(`/api/recordings/${second.id}/send`, { method: "POST" });
    await until(async () => (await upload(first.id))?.readable === true);
    // The Mac quits while the first video waits and the second has not started.
    const closing = daemon.close();
    net.release();
    await closing;
    const queue = JSON.parse(await readFile(join(home, "server", "queue.json"), "utf8")) as { items: { id: string; state: string }[] };
    expect(queue.items.filter((e) => e.state !== "done").map((e) => e.id)).toEqual([first.id, second.id]);

    daemon = await startDaemon(daemonOpts(home));
    await until(async () => (await upload(first.id))?.state === "done" && (await upload(second.id))?.state === "done");
    for (const rec of [first, second]) {
      expect(await sha(server.store.file(rec.id, "video.mp4"))).toBe(await sha(daemon.store.file(rec.id, "video.mp4")));
      expect((await server.store.readMeta(rec.id)).delivery).toEqual({ video: "available" });
    }
  });

  it("a sent screenshot has its picture on the server, never the original or the annotations; an edit replaces it", async () => {
    const original = solidPng(64, 48, [200, 30, 30]);
    const created = await fetch(`${daemon.url}/api/screenshots?app=Safari`, { method: "POST", body: new Uint8Array(original) });
    const shot = (await created.json()) as Rec;
    await daemon.processed(shot.id);
    // The editor's save: annotations, then the flattened picture.
    const annotations = {
      version: 1,
      width: 64,
      height: 48,
      crop: null,
      items: [{ type: "blur", rect: { x: 0, y: 0, width: 10, height: 10 } }],
    };
    await fetch(`${daemon.url}/api/recordings/${shot.id}/annotations?staged=1`, { method: "PUT", body: JSON.stringify(annotations) });
    await fetch(`${daemon.url}/api/recordings/${shot.id}/image?annotations=staged`, {
      method: "PUT",
      body: new Uint8Array(solidPng(64, 48, [10, 10, 10])),
    });
    expect(existsSync(daemon.store.file(shot.id, "annotations.json"))).toBe(true);

    await api(`/api/recordings/${shot.id}/send`, { method: "POST" });
    await until(async () => (await upload(shot.id))?.state === "done");
    const onServer = (await readdir(server.store.dir(shot.id))).sort();
    expect(onServer).toEqual(["events.jsonl", "image.png", "meta.json", "poster.jpg"]);
    expect(await sha(server.store.file(shot.id, "image.png"))).toBe(await sha(daemon.store.file(shot.id, "image.png")));

    // The server refuses those files even when asked straight.
    const direct = await fetch(`${serverUrl()}/api/uploads/${shot.id}/original.png?offset=0`, {
      method: "PUT",
      headers: { authorization: `Bearer ${owner}`, "x-tape-total": "1", "x-tape-sha256": "0".repeat(64) },
      body: "x",
    });
    expect(direct.status).toBe(403);

    // Edited again on the Mac: the new image.png replaces the server's.
    const edited = solidPng(64, 48, [30, 200, 30]);
    await fetch(`${daemon.url}/api/recordings/${shot.id}/image`, { method: "PUT", body: new Uint8Array(edited) });
    await until(async () => (await readFile(server.store.file(shot.id, "image.png"))).equals(edited));
    await until(async () => (await upload(shot.id))?.state === "done");
    expect(await readdir(server.store.dir(shot.id))).not.toContain("original.png");
    expect((await server.store.readMeta(shot.id)).screenshot?.revision).toBe(3);

    const remote = await agent();
    const res = await call(remote, "get_recording", { recording: `tape://r/${shot.id}` });
    expect(res.content.some((c) => c.type === "image")).toBe(true);
    await remote.close();
  });

  it("Auto sends what is made after it was switched on, never what was there before", async () => {
    const before = await record("Before Auto");
    const view = await put("/api/server", { mode: "auto" });
    expect(view.mode).toBe("auto");
    const after = await record("After Auto");
    await until(async () => (await upload(after.id))?.state === "done");
    expect(await upload(before.id)).toBeUndefined();
    expect(await server.store.exists(before.id)).toBe(false);
    await put("/api/server", { mode: "manual" });
  });

  it("in Auto the ref is tape://r/<id> from the start, and the server tells an agent to wait while the Mac processes", async () => {
    await put("/api/server", { mode: "auto" });
    let done = () => {};
    processingGate = new Promise((r) => (done = r));
    try {
      // The ref Tape.app copies comes from this answer: it must already be the one the other machine resolves.
      const started = await api<Rec & { videoPath: string }>("/api/recordings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Pasted right after Stop", startedAtMs: Date.now() }),
      });
      expect(started.ref).toBe(`tape://r/${started.id}`);
      expect(started.upload).toMatchObject({ state: "queued", waiting: true, readable: false });
      await api(`/api/recordings/${started.id}/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: sampleEvents(started.startedAtMs), source: { id: "ext1", name: "Chromium", kind: "chromium" } }),
      });
      await copyFile(silentVideo(), started.videoPath);
      await api(`/api/recordings/${started.id}/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ startedAtMs: started.startedAtMs }),
      });

      // The Mac still processes: the server knows the id and nothing else, and says so instead of "not found".
      await until(() => server.store.exists(started.id));
      expect((await server.store.readMeta(started.id)).status).toBe("processing");
      expect(existsSync(server.store.file(started.id, "events.jsonl"))).toBe(false);
      const client = await agent();
      const early = await call(client, "get_recording", { recording: `tape://r/${started.id}` });
      expect(early.isError).toBeFalsy();
      expect(early.content[0]!.text).toContain("the owner's Mac is still processing this recording");

      done();
      await until(async () => (await upload(started.id))?.state === "done");
      const ready = await call(client, "get_recording", { recording: `tape://r/${started.id}` });
      expect(ready.content[0]!.text).toContain("ready");
      expect(ready.content[0]!.text).not.toContain("still processing");
      expect((await server.store.readEvents(started.id)).length).toBeGreaterThan(0);
      await client.close();
    } finally {
      done();
      processingGate = null;
      await put("/api/server", { mode: "manual" });
    }
  });

  it("an item Auto waits on can be kept on this Mac, and switching to Manual keeps the rest", async () => {
    await put("/api/server", { mode: "auto" });
    let done = () => {};
    processingGate = new Promise((r) => (done = r));
    try {
      const start = (title: string) =>
        api<Rec & { videoPath: string }>("/api/recordings", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title, startedAtMs: Date.now() }),
        });
      const stop = async (rec: Rec & { videoPath: string }) => {
        await copyFile(silentVideo(), rec.videoPath);
        await api(`/api/recordings/${rec.id}/stop`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ startedAtMs: rec.startedAtMs }),
        });
      };
      const kept = await start("Kept here");
      await stop(kept);
      await until(() => server.store.exists(kept.id));
      await api(`/api/recordings/${kept.id}/send`, { method: "DELETE" });
      expect(await upload(kept.id)).toBeUndefined();
      expect((await api<Rec>(`/api/recordings/${kept.id}`)).ref).toMatch(/^tape:\/\/\d+/);
      expect(await server.store.exists(kept.id)).toBe(false);

      const other = await start("Mode changed");
      await stop(other);
      await until(() => server.store.exists(other.id));
      await put("/api/server", { mode: "manual" });
      expect(await upload(other.id)).toBeUndefined();
      expect(await server.store.exists(other.id)).toBe(false);

      done();
      expect((await daemon.processed(kept.id)).status).toBe("ready");
      expect((await daemon.processed(other.id)).status).toBe("ready");
      await daemon.remote.idle();
      expect(await upload(kept.id)).toBeUndefined();
      expect(await server.store.exists(kept.id)).toBe(false);
      expect(await server.store.exists(other.id)).toBe(false);
    } finally {
      done();
      processingGate = null;
      await put("/api/server", { mode: "manual" });
    }
  });

  it("says a recording was not sent yet instead of a bare not found", async () => {
    const client = await agent();
    const res = await call(client, "get_recording", { recording: "tape://r/zzzzzzzzzz" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("is not on this Tape Server");
    await client.close();
  });

  it("Cancel stops an upload and removes what reached the server", async () => {
    const rec = await record("Changed my mind");
    net.hold();
    await api(`/api/recordings/${rec.id}/send`, { method: "POST" });
    await until(async () => (await upload(rec.id))?.readable === true);
    await api(`/api/recordings/${rec.id}/send`, { method: "DELETE" });
    net.release();
    expect(await upload(rec.id)).toBeUndefined();
    await until(async () => !(await server.store.exists(rec.id)));
  });

  /** Makes the server's copy of a recording look last sent `days` ago. */
  async function age(id: string, days: number) {
    const at = new Date(Date.now() - days * 86_400_000);
    for (const f of await readdir(server.store.dir(id))) await utimes(server.store.file(id, f), at, at);
  }
  async function sent(title: string): Promise<Rec> {
    const rec = await record(title);
    await api(`/api/recordings/${rec.id}/send`, { method: "POST" });
    await until(async () => (await upload(rec.id))?.state === "done");
    return rec;
  }

  it("deletes a copy 14 days after it was last sent, and the Mac offers to send it again", async () => {
    const old = await sent("Sent long ago");
    const recent = await sent("Sent last week");
    await age(old.id, 15);
    await age(recent.id, 13);
    expect(await server.applyRetention()).toEqual([old.id]);
    expect(existsSync(server.store.dir(old.id))).toBe(false);
    expect(await server.store.exists(recent.id)).toBe(true);

    await daemon.remote.reconcile();
    expect(await upload(old.id)).toBeUndefined();
    expect((await api<Rec>(`/api/recordings/${old.id}`)).ref).toMatch(/^tape:\/\/\d+/);
    expect((await upload(recent.id))?.state).toBe("done");

    // The recording itself is still on the Mac: sending it again brings it back whole, under the same ref.
    await api(`/api/recordings/${old.id}/send`, { method: "POST" });
    await until(async () => (await upload(old.id))?.state === "done");
    expect(await sha(server.store.file(old.id, "video.mp4"))).toBe(await sha(daemon.store.file(old.id, "video.mp4")));
    expect(await server.applyRetention()).toEqual([]);
  });

  it("a rename on the Mac does not bring back a copy the server cleared", async () => {
    const rec = await sent("Cleared, then renamed");
    await age(rec.id, 15);
    await server.applyRetention();
    await api(`/api/recordings/${rec.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "New title" }),
    });
    await daemon.remote.idle();
    expect(existsSync(server.store.dir(rec.id))).toBe(false);
    expect(await upload(rec.id)).toBeUndefined();
  });

  it("an upload paused for longer than the retention starts over and arrives whole", async () => {
    const rec = await record("Paused for weeks");
    net.hold();
    await api(`/api/recordings/${rec.id}/send`, { method: "POST" });
    await until(async () => (await upload(rec.id))?.readable === true);
    const closing = daemon.close();
    net.release();
    await closing;
    // The half-sent copy ages out while the Mac is away.
    await age(rec.id, 15);
    expect(await server.applyRetention()).toEqual([rec.id]);

    daemon = await startDaemon(daemonOpts(home));
    await until(async () => (await upload(rec.id))?.state === "done");
    for (const name of ["events.jsonl", "video.mp4"])
      expect(await sha(server.store.file(rec.id, name))).toBe(await sha(daemon.store.file(rec.id, name)));
    expect((await stat(server.store.file(rec.id, "meta.json"))).size).toBeGreaterThan(0);
  });

  it("reads TAPE_SERVER_RETENTION_DAYS as days or never, and refuses a typo", () => {
    expect(parseRetentionDays(undefined)).toBe(14);
    expect(parseRetentionDays("90")).toBe(90);
    expect(parseRetentionDays("never")).toBeNull();
    for (const typo of ["0", "-1", "2w", "1.5"]) expect(() => parseRetentionDays(typo)).toThrow(/TAPE_SERVER_RETENTION_DAYS/);
  });

  it("mints a read token for another machine with a ready config per agent", async () => {
    const setup = await api<{
      token: { secret: string; kind: string; name: string };
      url: string;
      agents: { id: string; manual: { text: string } }[];
    }>("/api/server/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "CI runner" }),
    });
    expect(setup.token).toMatchObject({ kind: "read", name: "CI runner" });
    expect(setup.url).toBe(`${serverUrl()}/mcp`);
    const claude = setup.agents.find((a) => a.id === "claude-code")!.manual.text;
    expect(claude).toContain(`--transport http tape ${serverUrl()}/mcp`);
    expect(claude).toContain(`Authorization: Bearer ${setup.token.secret}`);
    // The minted token reads.
    const remote = await agent(setup.token.secret);
    expect((await call(remote, "list_recordings", {})).isError).toBeFalsy();
    await remote.close();
    const listed = await api<{ name: string }[]>("/api/server/tokens");
    expect(listed.map((t) => t.name)).toContain("CI runner");
    expect(JSON.stringify(listed)).not.toContain(setup.token.secret);
  });

  it("disconnect forgets the token and what was waiting", async () => {
    const view = await api<ServerConnection>("/api/server", { method: "DELETE" });
    expect(view.connected).toBe(false);
    expect(existsSync(join(home, "server", "config.json"))).toBe(false);
  });
});
