import { chmod, copyFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import pkg from "../package.json" with { type: "json" };
import { CHROME_WEB_STORE_ID, chromeWebStoreUrl } from "../src/core/extension.ts";
import { RecordingStore } from "../src/core/store.ts";
import { EXTENSION_IDS, startDaemon, type Daemon } from "../src/daemon/server.ts";
import { sampleEvents, silentVideo, tempHome } from "./helpers.ts";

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

  // No budget of its own: a loaded runner can take longer than any fixed one, and the test's timeout ends a
  // wait for something that never happens.
  const until = async (cond: () => boolean | Promise<boolean>) => {
    while (!(await cond())) await new Promise((r) => setTimeout(r, 20));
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
      number: number;
      videoPath: string;
      startedAtMs: number;
      ref: string;
      link: string;
    };
    expect(created.number).toBeGreaterThanOrEqual(1);
    expect(created.ref).toBe(`tape://${created.number}`);
    expect(created.link).toBe(`http://localhost:${daemon.port}/r/${created.id}`);
    await until(() => ext.messages.some((m) => m.type === "start" && m.recordingId === created.id));
    // The menu bar app did not say otherwise, so only the active tab is captured.
    expect(ext.messages.find((m) => m.type === "start")!.scope).toBe("activeTab");

    // A second start while one runs is refused.
    expect((await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: "{}" })).status).toBe(409);

    ext.ws.send(JSON.stringify({ type: "events", recordingId: created.id, events: sampleEvents(created.startedAtMs) }));
    await copyFile(silentVideo(), created.videoPath);
    // The socket and the stop request race; stop only once the batch is on disk and its source is named on the
    // recording (a stop during that meta.json write would race it), not after a guess at how long that takes.
    await until(
      async () =>
        (await daemon.store.readRawEvents(created.id)).length === sampleEvents(0).length &&
        !!(await daemon.store.readMeta(created.id)).sources?.length,
    );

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

    // What the copied ref costs an agent: get_recording's overview of 9 events and a header, in tokens.
    const { tokens } = (await (await fetch(`${daemon.url}/api/recordings/${created.id}/tokens`)).json()) as { tokens: number };
    expect(tokens).toBeGreaterThan(50);
    expect(tokens).toBeLessThan(5000);

    // Late event writes after finalization are ignored so #index refs stay stable.
    await fetch(`${daemon.url}/api/recordings/${created.id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: [{ kind: "console", t: created.startedAtMs + 500, level: "error", message: "late-event" }] }),
    });
    expect(((await (await fetch(`${daemon.url}/api/recordings/${created.id}/events`)).json()) as unknown[]).length).toBe(9);

    const range = await fetch(`${daemon.url}/api/recordings/${created.id}/video`, { headers: { range: "bytes=0-99" } });
    expect(range.status).toBe(206);
    expect((await range.arrayBuffer()).byteLength).toBe(100);

    const page = await fetch(`${daemon.url}/r/${created.id}`);
    expect(page.headers.get("content-type")).toContain("text/html");
    const resolved = (await (
      await fetch(`${daemon.url}/api/resolve?ref=${encodeURIComponent(`tape://${created.number}/@0:09`)}`)
    ).json()) as { id: string; number: number; atMs: number; viewerPath: string };
    expect(resolved).toMatchObject({ id: created.id, number: created.number, atMs: 9000, viewerPath: `/r/${created.id}?at=9000` });
    const openRedirect = await fetch(`${daemon.url}/open?ref=${encodeURIComponent(`tape://${created.number}#2`)}`, {
      redirect: "manual",
    });
    expect(openRedirect.status).toBe(302);
    expect(openRedirect.headers.get("location")).toBe(`/r/${created.id}?event=2`);
    const missingResolve = await fetch(`${daemon.url}/api/resolve?ref=tape://999999`);
    expect(missingResolve.status).toBe(404);
    const missingBody = (await missingResolve.json()) as { error: string };
    expect(missingBody.error).not.toContain("/recordings");
    expect((await fetch(`${daemon.url}/api/resolve?ref=tape://start`)).status).toBe(400);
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

  it("survives a client that drops a download while the file is being opened (#130)", async () => {
    const rec = await daemon.store.create({ title: "Dropped download", startedAtMs: Date.now() });
    await copyFile(silentVideo(), daemon.store.file(rec.id, "video.mp4"));
    await daemon.store.updateMeta(rec.id, (m) => {
      m.status = "ready";
      m.video = { file: "video.mp4", width: 1920, height: 1080, hasAudio: false };
    });
    const path = `/api/recordings/${rec.id}/video`;
    const full = await fetch(`${daemon.url}${path}`);
    expect(full.status).toBe(200);
    await full.arrayBuffer();
    // The request arrives, then the connection is reset before the daemon starts to send.
    const drop = () =>
      new Promise<void>((done) => {
        const socket = connect(daemon.port, "127.0.0.1", () => {
          socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\n\r\n`, () => {
            socket.resetAndDestroy();
            done();
          });
        });
        socket.on("error", () => done());
      });
    // What pipeline throws on a closed response reaches no caller: without the fix it is an unhandled rejection here,
    // which ends the daemon's own process.
    const thrown: unknown[] = [];
    const collect = (err: unknown) => thrown.push(err);
    process.on("unhandledRejection", collect);
    try {
      for (let i = 0; i < 150; i++) await drop();
      expect((await fetch(`${daemon.url}/api/health`)).ok).toBe(true);
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      process.off("unhandledRejection", collect);
    }
    expect(thrown).toEqual([]);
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
    // The wait for the extension's last batch stays open until the checks below are done, however slow the runner.
    let endFlush!: () => void;
    const flushWindow = new Promise<void>((r) => (endFlush = r));
    const d = await startDaemon({ store: new RecordingStore(await tempHome()), port: 0, log: () => {}, flushWindow: () => flushWindow });
    const post = (path: string) =>
      fetch(`${d.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const processing = async () => ((await (await fetch(`${d.url}/api/health`)).json()) as { processing: number }).processing;
    try {
      expect(await processing()).toBe(0);
      const rec = (await (await post("/api/recordings")).json()) as { id: string; startedAtMs: number };
      expect(await processing()).toBe(0);
      expect((await post(`/api/recordings/${rec.id}/process`)).status).toBe(409);
      // Counted from the stop on, through the wait for the extension's last batch.
      await post(`/api/recordings/${rec.id}/stop`);
      expect(await processing()).toBe(1);
      // Calling /process during the flush window defers to the stop job without freezing early or spawning a duplicate.
      expect((await post(`/api/recordings/${rec.id}/process`)).status).toBe(202);
      expect(await processing()).toBe(1);
      await fetch(`${d.url}/api/recordings/${rec.id}/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: [{ kind: "console", t: rec.startedAtMs + 100, level: "error", message: "flush-batch" }] }),
      });
      endFlush();
      await d.processed(rec.id);
      expect(await processing()).toBe(0);
      expect(((await (await fetch(`${d.url}/api/recordings/${rec.id}/events`)).json()) as unknown[]).length).toBe(1);
    } finally {
      endFlush(); // close() waits for the job
      await d.close();
    }
  });

  // A file can go between the daemon's stat and its read, as when a recording moves to the Trash while the library
  // loads its poster. A poster the daemon can stat but not open stands for that here. (Root opens it anyway.)
  it.skipIf(process.getuid?.() === 0)("answers a file it cannot open with 404 and keeps running", async () => {
    const store = new RecordingStore(await tempHome());
    const rec = await store.create({ startedAtMs: Date.now() - 10_000 });
    const poster = store.file(rec.id, "poster.jpg");
    await writeFile(poster, "jpeg");
    await chmod(poster, 0);
    const d = await startDaemon({ store, port: 0, process: { transcribe: false }, log: () => {} });
    try {
      expect((await fetch(`${d.url}/api/recordings/${rec.id}/poster.jpg`)).status).toBe(404);
      expect((await fetch(`${d.url}/api/health`)).ok).toBe(true);
    } finally {
      await d.close();
    }
  });

  // A file can go between the daemon's stat and its read, as when a recording moves to the Trash while the library
  // loads its poster. A poster the daemon can stat but not open stands for that here. (Root opens it anyway.)
  it.skipIf(process.getuid?.() === 0)("answers a file it cannot open with 404 and keeps running", async () => {
    const store = new RecordingStore(await tempHome());
    const rec = await store.create({ startedAtMs: Date.now() - 10_000 });
    const poster = store.file(rec.id, "poster.jpg");
    await writeFile(poster, "jpeg");
    await chmod(poster, 0);
    const d = await startDaemon({ store, port: 0, process: { transcribe: false }, log: () => {} });
    try {
      expect((await fetch(`${d.url}/api/recordings/${rec.id}/poster.jpg`)).status).toBe(404);
      expect((await fetch(`${d.url}/api/health`)).ok).toBe(true);
    } finally {
      await d.close();
    }
  });

  it("keeps events frozen during retranscription even after a daemon restart", async () => {
    const store = new RecordingStore(await tempHome());
    const start = Date.now() - 10_000;
    const rec = await store.create({ startedAtMs: start, title: "Waiting transcript" });
    await store.appendEvents(rec.id, [{ kind: "console", t: start + 1000, level: "error", message: "initial" }]);
    await store.updateMeta(rec.id, (m) => {
      m.status = "processing";
      m.endedAtMs = start + 5000;
      m.video = { file: "video.mp4", width: 1280, height: 720, hasAudio: true };
      m.transcript = { status: "waiting" };
    });
    const d = await startDaemon({ store, port: 0, process: { transcribe: false }, log: () => {} });
    try {
      await fetch(`${d.url}/api/recordings/${rec.id}/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: [{ kind: "console", t: start + 500, level: "error", message: "late-retranscribe" }] }),
      });
      const events = (await (await fetch(`${d.url}/api/recordings/${rec.id}/events`)).json()) as unknown[];
      expect(events).toHaveLength(1);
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
