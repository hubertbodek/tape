import { copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import pkg from "../package.json" with { type: "json" };
import { CHROME_WEB_STORE_ID, chromeWebStoreUrl } from "../src/core/extension.ts";
import { extractFrame, overviewGrid, probe } from "../src/core/media.ts";
import { processRecording } from "../src/core/process.ts";
import { RecordingStore } from "../src/core/store.ts";
import { modelPath } from "../src/core/transcribe.ts";
import { EXTENSION_IDS, startDaemon, type Daemon } from "../src/daemon/server.ts";
import { createServer } from "../src/mcp/server.ts";
import { fixtureVideo, jpegSize, sampleEvents, silentVideo, tempHome } from "./helpers.ts";

type ToolResult = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean };

describe("media", () => {
  it("probes, extracts sized and cropped frames, and builds an overview grid", async () => {
    const video = silentVideo();
    const info = await probe(video);
    expect(info).toMatchObject({ width: 1920, height: 1080, hasAudio: false });
    expect(info.durationMs).toBeGreaterThan(3900);

    expect(jpegSize(await extractFrame(video, 1000, { size: "small" }))).toEqual({ width: 640, height: 360 });
    expect(jpegSize(await extractFrame(video, 1000, { size: "full" }))).toEqual({ width: 1920, height: 1080 });
    // Top-right quarter at full resolution: 960×540, under the 720p cap so not scaled.
    expect(jpegSize(await extractFrame(video, 1000, { size: "medium", region: { x: 0.5, y: 0, w: 0.5, h: 0.5 } }))).toEqual({
      width: 960,
      height: 540,
    });
    // Past the end clamps to the last frame instead of failing.
    expect((await extractFrame(video, 60_000, { size: "small", durationMs: info.durationMs })).length).toBeGreaterThan(1000);

    const grid = await overviewGrid(video, info.durationMs);
    expect(grid.times).toHaveLength(12);
    const size = jpegSize(grid.image);
    expect(size.height).toBe((270 + 8) * 3);
    expect(size.width).toBe((480 + 8) * 4);
  });
});

describe("recording → MCP", () => {
  let store: RecordingStore;
  let id: string;
  let client: Client;
  const start = Date.UTC(2026, 11, 5, 10, 0, 0);

  beforeAll(async () => {
    store = new RecordingStore(await tempHome());
    const meta = await store.create({ startedAtMs: start, title: "Save button" });
    id = meta.id;
    await copyFile(fixtureVideo(), store.file(id, "video.mp4"));
    await store.appendEvents(id, sampleEvents(start));
    const transcribe = existsSync(modelPath());
    const done = await processRecording(store, id, { transcribe });
    expect(done.status, done.error).toBe("ready");

    const server = createServer(store);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
  }, 180_000);

  afterAll(async () => client?.close());

  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<ToolResult>;

  it("lists the tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["get_console", "get_events", "get_frames", "get_network", "get_recording", "get_transcript", "list_recordings"].sort(),
    );
  });

  it("get_recording returns the merged timeline from a link", async () => {
    const res = await call("get_recording", { recording: `http://localhost:47823/r/${id}` });
    const text = res.content[0]!.text!;
    expect(text).toContain(`# Recording ${id}: Save button`);
    expect(text).toContain("Screen 1280×720, with microphone");
    expect(text).toMatch(/POST http:\/\/localhost:3000\/api\/settings → 500/);
    expect(text).toContain('Clicked <button> "Save" (button#save)');
  });

  it("get_frames returns an overview grid and specific frames as JPEG images", async () => {
    const overview = await call("get_frames", { recording: id });
    expect(overview.isError).toBeFalsy();
    const img = overview.content.find((c) => c.type === "image")!;
    expect(img.mimeType).toBe("image/jpeg");
    expect(overview.content[0]!.text).toMatch(/4×3 grid/);

    const at = await call("get_frames", { recording: id, mode: "at", at: [1500, 3000], size: "small" });
    const images = at.content.filter((c) => c.type === "image");
    expect(images).toHaveLength(2);
    expect(jpegSize(Buffer.from(images[0]!.data!, "base64"))).toEqual({ width: 640, height: 360 });
    expect(at.content[0]!.text).toBe("Frame at 0:01.500 (1500 ms)");

    const tooMany = await call("get_frames", { recording: id, mode: "at", at: Array.from({ length: 31 }, (_, i) => i * 100) });
    expect(tooMany.isError).toBe(true);
  });

  it("get_network filters and shows bodies", async () => {
    const res = await call("get_network", { recording: id, statusCode: ["5xx"] });
    const text = res.content[0]!.text!;
    expect(text.split("\n")[0]).toMatch(/^1 matching event; \[0:00\] = 2026-12-05T10:00:00.000Z/);
    expect(text).toContain('{"error":"db timeout"}');

    const all = await call("get_network", { recording: id, bodies: "all", format: "json" });
    const parsed = JSON.parse(all.content[0]!.text!) as { total: number; events: Array<{ url: string }> };
    expect(parsed.total).toBe(3);
  });

  it("get_console and get_events read the rest", async () => {
    const con = await call("get_console", { recording: id, logLevel: ["error"] });
    expect(con.content[0]!.text).toContain("console.error: Save failed: db timeout");
    expect(con.content[0]!.text).toContain("at save (app.js:10:5)");
    const user = await call("get_events", { recording: id, types: ["user"] });
    expect(user.content[0]!.text).toContain('Typed "a@b.co" into <input> (input[name=email])');
    const list = await call("list_recordings", {});
    expect(list.content[0]!.text).toContain(id);
  });

  it.skipIf(!existsSync(modelPath()))("transcribes the Polish voiceover locally", async () => {
    const res = await call("get_transcript", { recording: id, format: "text" });
    const said = res.content[0]!.text!.toLowerCase();
    expect(said).toMatch(/zapisz/);
    expect(said).toMatch(/serwer|błąd/);
    const meta = await store.readMeta(id);
    expect(meta.transcript).toMatchObject({ status: "done", language: "pl" });
    const vtt = await call("get_transcript", { recording: id });
    expect(vtt.content[0]!.text).toMatch(/^WEBVTT/);
  });
});

describe("daemon", () => {
  let daemon: Daemon;
  beforeAll(async () => {
    delete process.env.TAPE_EXTENSION_IDS; // a developer's own override must not widen what these tests expect
    delete process.env.TAPE_CHROME_WEB_STORE_ID;
    daemon = await startDaemon({
      store: new RecordingStore(await tempHome()),
      port: 0,
      process: { transcribe: false },
      flushMs: 200,
      log: () => {},
    });
  });
  afterAll(async () => daemon?.close());

  function connectExtension(): Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>> }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext`, { origin: `chrome-extension://${EXTENSION_IDS[0]}` });
      const messages: Array<Record<string, unknown>> = [];
      ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "hello", source: { id: "ext1", name: "Test Chromium", kind: "chromium" } }));
        resolve({ ws, messages });
      });
      ws.on("error", reject);
    });
  }

  const until = async (cond: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it("names the browser by the app that owns the connection, not by what the extension reports", async () => {
    const named = await startDaemon({
      store: new RecordingStore(await tempHome()),
      port: 0,
      process: { transcribe: false },
      log: () => {},
      browserApp: async (port) => (port > 0 ? "Helium" : undefined),
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${named.port}/ext`, { origin: `chrome-extension://${EXTENSION_IDS[0]}` });
      await new Promise((r) => ws.on("open", r));
      ws.send(JSON.stringify({ type: "hello", source: { id: "ext2", name: "Google Chrome 148", kind: "chromium" } }));
      await until(() => named.extensions().length === 1);
      expect(named.extensions()[0]!.name).toBe("Helium 148");
      ws.close();
    } finally {
      await named.close();
    }
  });

  it("tells the extension and /api/health which checkout, extension version, and Tape version it runs", async () => {
    const ext = await connectExtension();
    await until(() => ext.messages.some((m) => m.type === "hello"));
    const hello = ext.messages.find((m) => m.type === "hello")!;
    expect(hello.extension).toMatch(/^[0-9a-f]{12}$/);
    const health = (await (await fetch(`${daemon.url}/api/health`)).json()) as {
      checkout: { commit: string };
      extension: string;
      version: string;
    };
    expect(health.extension).toBe(hello.extension);
    expect(health.checkout.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(health.version).toBe(pkg.version);
    ext.ws.close();
    await until(() => daemon.extensions().length === 0);
  });

  it("runs a recording end to end: start, extension events, stop, processing", async () => {
    const ext = await connectExtension();
    await until(() => ext.messages.some((m) => m.type === "hello"));
    await until(() => daemon.extensions().length === 1);

    const created = (await (await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: "{}" })).json()) as {
      id: string;
      videoPath: string;
      startedAtMs: number;
      link: string;
    };
    expect(created.link).toBe(`http://localhost:${daemon.port}/r/${created.id}`);
    await until(() => ext.messages.some((m) => m.type === "start" && m.recordingId === created.id));
    // The menu bar app did not say otherwise, so only the active tab is captured.
    expect(ext.messages.find((m) => m.type === "start")!.scope).toBe("activeTab");

    // A second start while one runs is refused.
    expect((await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: "{}" })).status).toBe(409);

    ext.ws.send(JSON.stringify({ type: "events", recordingId: created.id, events: sampleEvents(created.startedAtMs) }));
    await copyFile(silentVideo(), created.videoPath);
    await until(() => true, 10);
    await new Promise((r) => setTimeout(r, 100));

    const stopRes = await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
      method: "POST",
      body: JSON.stringify({ startedAtMs: created.startedAtMs, width: 1920, height: 1080, hasAudio: false }),
    });
    expect(stopRes.status).toBe(200);
    await until(() => ext.messages.some((m) => m.type === "stop"));
    const meta = await daemon.processed(created.id);
    expect(meta.status).toBe("ready");
    expect(meta.sources).toEqual([{ id: "ext1", name: "Test Chromium", kind: "chromium" }]);
    expect(meta.captureScope).toBe("activeTab");

    const events = (await (await fetch(`${daemon.url}/api/recordings/${created.id}/events`)).json()) as unknown[];
    expect(events).toHaveLength(9);

    const range = await fetch(`${daemon.url}/api/recordings/${created.id}/video`, { headers: { range: "bytes=0-99" } });
    expect(range.status).toBe(206);
    expect((await range.arrayBuffer()).byteLength).toBe(100);

    const page = await fetch(`${daemon.url}/r/${created.id}`);
    expect(page.headers.get("content-type")).toContain("text/html");
    const poster = await fetch(`${daemon.url}/api/recordings/${created.id}/poster.jpg`);
    expect(poster.headers.get("content-type")).toBe("image/jpeg");
    ext.ws.close();
  });

  it("passes the all-tabs setting through to the extension and the recording", async () => {
    const ext = await connectExtension();
    const created = (await (
      await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
    ).json()) as {
      id: string;
      captureScope: string;
    };
    expect(created.captureScope).toBe("allTabs");
    await until(() => ext.messages.some((m) => m.type === "start" && m.scope === "allTabs"));
    await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, { method: "POST", body: JSON.stringify({ discard: true }) });
    ext.ws.close();
  });

  it("refuses writes from other websites and sockets from pages", async () => {
    const res = await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: "{}", headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext`, { origin: "https://evil.example" });
        ws.on("open", resolve);
        ws.on("error", reject);
      }),
    ).rejects.toThrow();
  });

  /** Status of a plain HTTP request or a WebSocket upgrade (101 when it went through). */
  function status(port: number, path: string, headers: Record<string, string>, method = "GET", upgrade = path === "/ext"): Promise<number> {
    const ws = {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    };
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method, headers: { ...(upgrade ? ws : {}), ...headers } });
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode!);
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("refuses requests addressed to another host name (DNS rebinding)", async () => {
    const p = daemon.port;
    expect(await status(p, "/api/recordings", { host: `evil.example:${p}` })).toBe(403);
    expect(await status(p, "/api/recordings", { host: `evil.example:${p}` }, "HEAD")).toBe(403);
    expect(await status(p, "/other", { host: `evil.example:${p}` }, "GET", true)).toBe(403);
    expect(await status(p, "/ext", { host: `evil.example:${p}` })).toBe(403);
    expect(await status(p, "/ext", { host: `evil.example:${p}`, origin: `chrome-extension://${EXTENSION_IDS[0]}` })).toBe(403);
    expect(await status(p, "/api/recordings", { host: `localhost:${p}` })).toBe(200);
    expect(await status(p, "/api/recordings", { host: `127.0.0.1:${p}` })).toBe(200);
    expect(await status(p, "/ext", { host: `localhost:${p}`, origin: `chrome-extension://${EXTENSION_IDS[0]}` })).toBe(101);
    expect(await status(p, "/ext", { host: `127.0.0.1:${p}` })).toBe(101);
  });

  it("accepts only the pinned extension, plus IDs from TAPE_EXTENSION_IDS", async () => {
    const p = daemon.port;
    const other = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    expect(await status(p, "/ext", { host: `127.0.0.1:${p}`, origin: other })).toBe(403);
    expect(await status(p, "/api/recordings/nope/process", { host: `127.0.0.1:${p}`, origin: other }, "POST")).toBe(403);

    process.env.TAPE_EXTENSION_IDS = " abcdefghijklmnopabcdefghijklmnop ,";
    const dev = await startDaemon({ store: new RecordingStore(await tempHome()), port: 0, log: () => {} }).finally(
      () => delete process.env.TAPE_EXTENSION_IDS,
    );
    try {
      expect(await status(dev.port, "/ext", { host: `127.0.0.1:${dev.port}`, origin: other })).toBe(101);
      expect(await status(dev.port, "/ext", { host: `127.0.0.1:${dev.port}`, origin: `chrome-extension://${EXTENSION_IDS[0]}` })).toBe(101);
    } finally {
      await dev.close();
    }
  });

  it("shuts down on POST /api/shutdown only when no recording runs, and never for another origin", async () => {
    let calls = 0;
    const d = await startDaemon({
      store: new RecordingStore(await tempHome()),
      port: 0,
      flushMs: 50,
      log: () => {},
      onShutdown: () => calls++,
    });
    const post = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${d.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
    try {
      expect((await post("/api/shutdown", { origin: "https://evil.example" })).status).toBe(403);
      const rec = (await (await post("/api/recordings")).json()) as { id: string };
      expect((await post("/api/shutdown")).status).toBe(409);
      await post(`/api/recordings/${rec.id}/stop`);
      expect(calls).toBe(0);
      // A start racing the shutdown: one of them wins, never both.
      const [start, stop] = await Promise.all([post("/api/recordings"), post("/api/shutdown")]);
      expect([
        [201, 409],
        [503, 202],
      ]).toContainEqual([start.status, stop.status]);
      if (start.status === 201) {
        await post(`/api/recordings/${((await start.json()) as { id: string }).id}/stop`);
        expect((await post("/api/shutdown")).status).toBe(202);
      }
      expect((await post("/api/recordings")).status).toBe(503);
      await until(() => calls === 1);
    } finally {
      await d.close();
    }
  });

  it("counts a stopped recording in /api/health processing until its processing ends", async () => {
    const d = await startDaemon({ store: new RecordingStore(await tempHome()), port: 0, log: () => {}, flushMs: 200 });
    const post = (path: string) =>
      fetch(`${d.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const processing = async () => ((await (await fetch(`${d.url}/api/health`)).json()) as { processing: number }).processing;
    try {
      expect(await processing()).toBe(0);
      const rec = (await (await post("/api/recordings")).json()) as { id: string };
      expect(await processing()).toBe(0);
      // Counted from the stop on, through the wait for the extension's last batch.
      await post(`/api/recordings/${rec.id}/stop`);
      expect(await processing()).toBe(1);
      await d.processed(rec.id);
      expect(await processing()).toBe(0);
    } finally {
      await d.close();
    }
  });

  it("allows TAPE_CHROME_WEB_STORE_ID on /ext and exposes its store URL on /api/setup", async () => {
    const defaultSetup = (await (await fetch(`${daemon.url}/api/setup`)).json()) as { extension: { storeUrl: string | null } };
    expect(defaultSetup.extension.storeUrl).toBe(chromeWebStoreUrl(CHROME_WEB_STORE_ID));

    const storeId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    process.env.TAPE_CHROME_WEB_STORE_ID = storeId;
    const withStore = await startDaemon({ store: new RecordingStore(await tempHome()), port: 0, log: () => {} }).finally(
      () => delete process.env.TAPE_CHROME_WEB_STORE_ID,
    );
    try {
      expect(await status(withStore.port, "/ext", { host: `127.0.0.1:${withStore.port}`, origin: `chrome-extension://${storeId}` })).toBe(
        101,
      );
      expect(
        await status(withStore.port, "/ext", {
          host: `127.0.0.1:${withStore.port}`,
          origin: `chrome-extension://${EXTENSION_IDS[0]}`,
        }),
      ).toBe(101);
      const setup = (await (await fetch(`${withStore.url}/api/setup`)).json()) as { extension: { storeUrl: string | null } };
      expect(setup.extension.storeUrl).toBe(`https://chromewebstore.google.com/detail/tape-capture/${storeId}`);
    } finally {
      await withStore.close();
    }
  });
});
