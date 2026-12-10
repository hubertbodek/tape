import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { DAY_MS } from "../src/core/retention.ts";
import {
  CONTEXT_WINDOW_MS,
  parseAnnotations,
  pngSize,
  renderScreenshotOverview,
  scaledImage,
  selectContext,
} from "../src/core/screenshot.ts";
import { indexEvents, parseRecordingRef, RecordingStore, RefError } from "../src/core/store.ts";
import type { AnnotationsFile, CapturedEvent, RecordingMeta } from "../src/core/types.ts";
import { EXTENSION_IDS, startDaemon, type Daemon } from "../src/daemon/server.ts";
import { createServer } from "../src/mcp/server.ts";
import { jpegSize, solidPng, tempHome } from "./helpers.ts";

type ToolResult = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean };
type Shot = RecordingMeta & { ref: string; link: string };

const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("screenshot: pure parts", () => {
  it("reads a PNG's size and refuses anything else", () => {
    expect(pngSize(solidPng(640, 360))).toEqual({ width: 640, height: 360 });
    expect(pngSize(Buffer.from("not a png at all, just some text to fill thirty-three bytes"))).toBeNull();
    expect(pngSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();
    expect(pngSize(solidPng(4, 4).subarray(0, 20))).toBeNull();
  });

  it("accepts the editor's annotations and refuses a file it does not understand", () => {
    const file: AnnotationsFile = {
      version: 1,
      width: 800,
      height: 600,
      scale: 2,
      crop: { x: 10, y: 20, width: 300, height: 200 },
      items: [
        { type: "arrow", from: { x: 1, y: 2 }, to: { x: 30, y: 40 }, color: "#ff3b30", width: 6 },
        { type: "rectangle", rect: { x: 5, y: 5, width: 50, height: 40 }, color: "#ffcc00", width: 4 },
        { type: "text", origin: { x: 60, y: 70 }, text: "this button", color: "#ff3b30", size: 28 },
        { type: "blur", rect: { x: 100, y: 100, width: 80, height: 20 } },
        { type: "pixelate", rect: { x: 200, y: 100, width: 80, height: 20 } },
      ],
    };
    expect(parseAnnotations(JSON.parse(JSON.stringify(file)))).toEqual(file);
    // Unknown keys are dropped, so the stored file holds only what the format names.
    expect(parseAnnotations({ ...file, extra: 1, items: [{ ...file.items[3], note: "x" }] }).items).toEqual([file.items[3]]);
    const bad = (body: unknown) => expect(() => parseAnnotations(body)).toThrowError(/annotations:/);
    bad(null);
    bad({ ...file, version: 2 });
    bad({ ...file, items: [{ type: "ellipse", rect: { x: 0, y: 0, width: 1, height: 1 } }] });
    bad({ ...file, items: [{ type: "blur", rect: { x: 0, y: 0, width: 0, height: 10 } }] });
    bad({ ...file, items: [{ type: "arrow", from: { x: 0, y: 0 }, to: { x: 1, y: Number.NaN }, color: "#ff3b30", width: 4 }] });
    bad({ ...file, items: [{ type: "text", origin: { x: 0, y: 0 }, text: "x", color: "red", size: 20 }] });
    bad({ ...file, crop: { x: 0, y: 0, width: -5, height: 10 } });
    expect((() => parseAnnotations({ ...file, version: 2 })) as () => unknown).toThrowError(expect.objectContaining({ status: 400 }));
  });

  it("keeps the tab, console errors and failed requests from the last minutes, and nothing else", () => {
    const at = Date.UTC(2026, 11, 8, 10, 0, 0);
    const events: CapturedEvent[] = [
      { kind: "console", t: at - CONTEXT_WINDOW_MS - 1, level: "error", message: "too old" },
      { kind: "console", t: at - 60_000, level: "error", message: "recent error" },
      { kind: "console", t: at - 50_000, level: "warn", message: "recent warning" },
      { kind: "console", t: at - 40_000, level: "log", message: "chatter" },
      { kind: "network", t: at - 30_000, requestId: "f1", method: "POST", url: "http://x/api/save", resourceType: "fetch", status: 500 },
      { kind: "network", t: at - 20_000, requestId: "f2", method: "GET", url: "http://x/api/me", resourceType: "fetch", status: 200 },
      { kind: "click", t: at - 10_000, selector: "button" },
      { kind: "console", t: at + 5_000, level: "error", message: "after the picture" },
      { kind: "tab", t: at, url: "http://x/settings", title: "Settings", initial: true },
    ];
    expect(selectContext(events, at).map((e) => (e.kind === "console" ? e.message : e.kind === "network" ? e.url : e.kind))).toEqual([
      "recent error",
      "recent warning",
      "http://x/api/save",
      "tab",
    ]);
    const flood: CapturedEvent[] = Array.from({ length: 80 }, (_, i) => ({
      kind: "console",
      t: at - 80_000 + i * 1000,
      level: "error",
      message: `e${i}`,
    }));
    const kept = selectContext(flood, at);
    expect(kept).toHaveLength(50);
    expect((kept[0] as { message: string }).message).toBe("e30"); // the newest 50
  });

  it("tape://capture is the app's command, never a recording id", () => {
    expect(() => parseRecordingRef("tape://capture")).toThrowError(RefError);
    expect(() => parseRecordingRef("tape://capture/window")).toThrowError(RefError);
  });
});

describe("screenshot: daemon and MCP", () => {
  let daemon: Daemon;
  let mcp: Client;
  let clock = Date.now();
  const original = solidPng(1200, 800, [200, 30, 30]);
  const flattened = solidPng(600, 400, [30, 200, 30]);

  beforeAll(async () => {
    delete process.env.TAPE_EXTENSION_IDS;
    daemon = await startDaemon({
      store: new RecordingStore(await tempHome()),
      port: 0,
      process: { transcribe: false },
      log: () => {},
      // Sockets are told apart by the browser the test names in its hello.
      browserApp: async () => undefined,
      now: () => clock,
    });
    const server = createServer(daemon.store);
    const [a, b] = InMemoryTransport.createLinkedPair();
    mcp = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), mcp.connect(b)]);
  });
  afterAll(async () => {
    await mcp?.close();
    await daemon?.close();
  });

  const call = (name: string, args: Record<string, unknown>) => mcp.callTool({ name, arguments: args }) as Promise<ToolResult>;
  const text = (r: ToolResult) => r.content.find((c) => c.type === "text")?.text ?? "";

  async function take(query = "", body: Buffer = original): Promise<Shot> {
    const res = await fetch(`${daemon.url}/api/screenshots${query}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(body),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as Shot;
  }

  /** A stand-in for the extension: answers each snapshot request with `reply`. */
  async function browser(reply: (scope: string) => { tab?: unknown; focused?: boolean; events?: unknown[] } | null) {
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext`, { origin: `chrome-extension://${EXTENSION_IDS[0]}` });
    const asked: Array<Record<string, unknown>> = [];
    ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as Record<string, unknown>;
      if (msg.type !== "snapshot") return;
      asked.push(msg);
      const answer = reply(String(msg.scope));
      if (answer) ws.send(JSON.stringify({ type: "snapshot", snapshotId: msg.snapshotId, ...answer }));
    });
    await new Promise((r) => ws.on("open", r));
    const before = daemon.extensions().length;
    ws.send(JSON.stringify({ type: "hello", source: { id: `ext-${Math.random()}`, name: "Chromium 141", kind: "chromium" } }));
    await until(() => daemon.extensions().length === before + 1);
    return {
      asked,
      close: async () => {
        ws.close();
        await until(() => daemon.extensions().length === before);
      },
    };
  }

  it("stores an uploaded PNG as its own kind with a tape:// number, and refuses what is not a PNG", async () => {
    const at = Date.now() - 1000;
    const shot = await take(`?mode=area&scale=2&capturedAtMs=${at}&app=Xcode`);
    expect(shot).toMatchObject({ kind: "screenshot", status: "processing", captureScope: "activeTab" });
    expect(shot.ref).toBe(`tape://${shot.number}`);
    expect(shot.screenshot).toEqual({ width: 1200, height: 800, scale: 2, mode: "area", capturedAtMs: at, app: "Xcode", revision: 1 });

    const ready = await daemon.processed(shot.id);
    expect(ready).toMatchObject({ status: "ready", title: "Screenshot of Xcode", titleGenerated: true, startedAtMs: at, endedAtMs: at });
    expect(ready.sources).toBeUndefined();
    for (const f of ["meta.json", "original.png", "image.png", "poster.jpg", "events.jsonl"]) {
      expect(existsSync(daemon.store.file(shot.id, f)), f).toBe(true);
    }
    expect(await readFile(daemon.store.file(shot.id, "original.png"))).toEqual(original);
    expect(await readFile(daemon.store.file(shot.id, "image.png"))).toEqual(original);
    expect(jpegSize(await readFile(daemon.store.file(shot.id, "poster.jpg"))).height).toBe(360);

    const listed = (await (await fetch(`${daemon.url}/api/recordings`)).json()) as Shot[];
    expect(listed.find((r) => r.id === shot.id)?.kind).toBe("screenshot");
    const resolved = (await (await fetch(`${daemon.url}/api/resolve?ref=${encodeURIComponent(shot.ref)}`)).json()) as { id: string };
    expect(resolved.id).toBe(shot.id);

    for (const body of [Buffer.from("<html>"), Buffer.alloc(0), Buffer.from(JSON.stringify({ png: true }))]) {
      const res = await fetch(`${daemon.url}/api/screenshots`, { method: "POST", body: new Uint8Array(body) });
      expect(res.status).toBe(400);
    }
    const evil = await fetch(`${daemon.url}/api/screenshots`, {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: new Uint8Array(original),
    });
    expect(evil.status).toBe(403);
    // A screenshot has no video; processing it would mark it failed.
    expect((await fetch(`${daemon.url}/api/recordings/${shot.id}/process`, { method: "POST" })).status).toBe(409);
    expect((await daemon.store.readMeta(shot.id)).status).toBe("ready");
  });

  it("asks the browser in front for its context, sanitizes it like a recording's, and gives an agent the picture with it", async () => {
    const at = Date.now();
    const chrome = await browser((scope) => ({
      tab: { id: 7, url: "http://localhost:3000/settings", title: "Settings — Acme", cookie: "must not be stored" },
      events: [
        {
          kind: "console",
          t: at - 12_000,
          level: "error",
          message: "Save failed: db timeout",
          stack: "Error\n  at save (app.js:1:1)",
          tabId: 7,
        },
        { kind: "console", t: at - 11_000, level: "log", message: "not context" },
        {
          kind: "network",
          t: at - 9_000,
          requestId: "f1",
          method: "post",
          url: "http://localhost:3000/api/save",
          resourceType: "fetch",
          status: 500,
          requestHeaders: { Authorization: "Bearer secret-token", "content-type": "application/json" },
          requestBody: '{"theme":"dark"}',
          responseBody: '{"error":"db timeout"}',
          tabId: 7,
        },
        { kind: "console", t: at - CONTEXT_WINDOW_MS - 5000, level: "error", message: "an hour ago" },
        { kind: "click", t: at - 1000, selector: "button", text: scope },
      ],
    }));
    const shot = await take(`?mode=window&scale=2&capturedAtMs=${at}&scope=activeTab`);
    const ready = await daemon.processed(shot.id);
    expect(chrome.asked).toHaveLength(1);
    expect(chrome.asked[0]).toMatchObject({ type: "snapshot", scope: "activeTab" });
    expect(ready).toMatchObject({ status: "ready", title: "Settings — Acme", startedAtMs: at - 12_000, endedAtMs: at });
    expect(ready.screenshot?.page).toEqual({ url: "http://localhost:3000/settings", title: "Settings — Acme" });
    expect(ready.sources?.map((s) => s.name)).toEqual(["Chromium 141"]);

    const raw = await readFile(daemon.store.file(shot.id, "events.jsonl"), "utf8");
    expect(raw).not.toMatch(/secret-token|must not be stored|not context|an hour ago/);
    const events = (await (await fetch(`${daemon.url}/api/recordings/${shot.id}/events`)).json()) as Array<Record<string, unknown>>;
    expect(events.map((e) => e.kind)).toEqual(["console", "network", "tab"]);
    expect(events[1]).toMatchObject({ method: "POST", status: 500, ms: 3000, requestHeaders: { authorization: "[redacted]" } });
    expect(events[2]).toMatchObject({ kind: "tab", url: "http://localhost:3000/settings", initial: true, ms: 12_000 });

    const got = await call("get_recording", { recording: shot.ref });
    const overview = text(got);
    expect(overview).toContain(`# Tape #${shot.number} (screenshot): Settings — Acme`);
    expect(overview).toContain("Screenshot of a window, 1200×800 px (2× display)");
    expect(overview).toContain('Page in front: "Settings — Acme" http://localhost:3000/settings');
    expect(overview).toContain("The picture has no annotations.");
    expect(overview).toMatch(/\[0:00 #0\] console\.error: Save failed: db timeout/);
    expect(overview).toMatch(/\[0:03 #1\] POST http:\/\/localhost:3000\/api\/save → 500/);
    expect(overview).toContain('response body: {"error":"db timeout"}');
    expect(overview).toContain("[0:12] Screenshot taken");
    expect(overview).not.toContain("secret-token");
    const image = got.content.find((c) => c.type === "image");
    expect(image?.mimeType).toBe("image/jpeg");
    expect(jpegSize(Buffer.from(image!.data!, "base64"))).toEqual({ width: 1200, height: 800 });

    // The other tools read the same events.
    expect(text(await call("get_network", { recording: shot.ref, statusCode: ["5xx"], headers: true }))).toContain(
      "authorization: [redacted]",
    );
    expect(text(await call("get_console", { recording: shot.ref }))).toContain("at save (app.js:1:1)");
    expect(text(await call("get_recording", { recording: `${shot.ref}#1` }))).toContain("## Focused event (#1)");
    const resource = await mcp.readResource({ uri: shot.ref });
    expect((resource.contents[0] as { text: string }).text).toContain("(screenshot)");

    // A region comes back at full resolution: a quarter of 1200×800.
    const zoom = await call("get_frames", { recording: shot.ref, size: "full", region: { x: 0, y: 0, w: 0.5, h: 0.5 } });
    expect(jpegSize(Buffer.from(zoom.content.find((c) => c.type === "image")!.data!, "base64"))).toEqual({ width: 600, height: 400 });

    // save_frames writes the same picture once, whatever `at` holds; get_frames stays read-only.
    const dir = join(await tempHome(), "saved");
    const saved = await call("save_frames", {
      recording: shot.ref,
      at: [0, 500],
      size: "full",
      region: { x: 0, y: 0, w: 0.5, h: 0.5 },
      saveTo: dir,
    });
    const file = join(dir, `${shot.id}-crop.jpg`);
    expect(text(saved)).toBe(`Saved the screenshot: ${file}`);
    expect(await readdir(dir)).toEqual([`${shot.id}-crop.jpg`]);
    expect(jpegSize(await readFile(file))).toEqual({ width: 600, height: 400 });
    await chrome.close();
  });

  it("asks only the browser that is the app in front, and passes the all-tabs setting on", async () => {
    const named = await startDaemon({
      store: new RecordingStore(await tempHome()),
      port: 0,
      log: () => {},
      // The first socket is Helium's, the second Google Chrome's.
      browserApp: (() => {
        let n = 0;
        return async () => (n++ === 0 ? "Helium" : "Google Chrome");
      })(),
      snapshotWaitMs: 300,
    });
    try {
      const connect = async (title: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${named.port}/ext`, { origin: `chrome-extension://${EXTENSION_IDS[0]}` });
        const asked: string[] = [];
        ws.on("message", (d) => {
          const msg = JSON.parse(d.toString()) as { type: string; snapshotId: string; scope: string };
          if (msg.type !== "snapshot") return;
          asked.push(msg.scope);
          ws.send(
            JSON.stringify({ type: "snapshot", snapshotId: msg.snapshotId, tab: { url: `http://${title}.test/`, title }, events: [] }),
          );
        });
        await new Promise((r) => ws.on("open", r));
        const before = named.extensions().length;
        ws.send(JSON.stringify({ type: "hello", source: { id: title, name: "Chromium 141", kind: "chromium" } }));
        await until(() => named.extensions().length === before + 1);
        return { ws, asked };
      };
      const helium = await connect("helium");
      const chrome = await connect("chrome");
      const post = async (query: string) => {
        const res = await fetch(`${named.url}/api/screenshots?${query}`, { method: "POST", body: new Uint8Array(original) });
        return named.processed(((await res.json()) as Shot).id);
      };

      const inChrome = await post("app=Google%20Chrome&scope=allTabs");
      expect(inChrome.screenshot?.page?.title).toBe("chrome");
      expect(inChrome.captureScope).toBe("allTabs");
      expect(chrome.asked).toEqual(["allTabs"]);
      expect(helium.asked).toEqual([]);

      // A picture of another app carries nothing from the browsers behind it.
      const inXcode = await post("app=Xcode");
      expect(inXcode.screenshot?.page).toBeUndefined();
      expect(inXcode.sources).toBeUndefined();
      expect(await named.store.readRawEvents(inXcode.id)).toEqual([]);
      expect(chrome.asked).toHaveLength(1);
      expect(helium.asked).toHaveLength(0);
      helium.ws.close();
      chrome.ws.close();
    } finally {
      await named.close();
    }
  });

  it("is ready without context when the browser never answers (an extension from before screenshots)", async () => {
    const quiet = await startDaemon({ store: new RecordingStore(await tempHome()), port: 0, log: () => {}, snapshotWaitMs: 150 });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${quiet.port}/ext`, { origin: `chrome-extension://${EXTENSION_IDS[0]}` });
      await new Promise((r) => ws.on("open", r));
      ws.send(JSON.stringify({ type: "hello", source: { id: "old", name: "Chromium 120", kind: "chromium" } }));
      await until(() => quiet.extensions().length === 1);
      const res = await fetch(`${quiet.url}/api/screenshots`, { method: "POST", body: new Uint8Array(original) });
      const ready = await quiet.processed(((await res.json()) as Shot).id);
      expect(ready.status).toBe("ready");
      expect(ready.sources).toBeUndefined();
      ws.close();
    } finally {
      await quiet.close();
    }
  });

  it("takes the editor's save: a new image.png and annotations.json, the original untouched and never given to an agent", async () => {
    const shot = await take("?mode=screen");
    await daemon.processed(shot.id);
    const base = `${daemon.url}/api/recordings/${shot.id}`;
    const empty = (await (await fetch(`${base}/annotations`)).json()) as AnnotationsFile;
    expect(empty).toEqual({ version: 1, width: 1200, height: 800, crop: null, items: [] });

    const annotations: AnnotationsFile = {
      version: 1,
      width: 1200,
      height: 800,
      crop: { x: 0, y: 0, width: 600, height: 400 },
      items: [{ type: "pixelate", rect: { x: 10, y: 10, width: 200, height: 40 } }],
    };
    const saved = await fetch(`${base}/image`, { method: "PUT", body: new Uint8Array(flattened) });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as Shot).screenshot).toMatchObject({ width: 600, height: 400, revision: 2 });
    const noted = await fetch(`${base}/annotations`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(annotations),
    });
    expect(((await noted.json()) as Shot).screenshot?.annotated).toBe(true);

    expect(await readFile(daemon.store.file(shot.id, "original.png"))).toEqual(original);
    expect(Buffer.from(await (await fetch(`${base}/original.png`)).arrayBuffer())).toEqual(original);
    expect(Buffer.from(await (await fetch(`${base}/image.png`)).arrayBuffer())).toEqual(flattened);
    expect(JSON.parse(await readFile(daemon.store.file(shot.id, "annotations.json"), "utf8"))).toEqual(annotations);
    expect(await (await fetch(`${base}/annotations`)).json()).toEqual(annotations);

    // An agent gets the flattened picture: 600×400 and green, where the original is 1200×800 and red.
    const got = await call("get_recording", { recording: shot.ref });
    expect(text(got)).toContain("The user annotated this picture");
    expect(text(got)).toContain("600×400 px");
    const jpeg = Buffer.from(got.content.find((c) => c.type === "image")!.data!, "base64");
    expect(jpegSize(jpeg)).toEqual({ width: 600, height: 400 });
    const full = await scaledImage(daemon.store.file(shot.id, "image.png"), { size: "full" });
    expect(full.equals(jpeg)).toBe(true);
    const frames = await call("get_frames", { recording: shot.ref, size: "full" });
    expect(Buffer.from(frames.content.find((c) => c.type === "image")!.data!, "base64").equals(jpeg)).toBe(true);
    for (const tool of ["get_recording", "get_frames", "get_events", "get_network", "get_console", "get_transcript"]) {
      const out = await call(tool, { recording: shot.ref });
      expect(JSON.stringify(out.content.filter((c) => c.type === "text")), tool).not.toContain("original.png");
    }

    // Removing every annotation clears the mark; a broken file is refused and the stored one stays.
    const refused = await fetch(`${base}/annotations`, { method: "PUT", body: JSON.stringify({ ...annotations, version: 9 }) });
    expect(refused.status).toBe(400);
    expect(await (await fetch(`${base}/annotations`)).json()).toEqual(annotations);
    expect((await fetch(`${base}/image`, { method: "PUT", body: Buffer.from("nope") })).status).toBe(400);
    const cleared = await fetch(`${base}/annotations`, { method: "PUT", body: JSON.stringify({ ...annotations, crop: null, items: [] }) });
    expect(((await cleared.json()) as Shot).screenshot?.annotated).toBeUndefined();

    // The picture's endpoints exist only on screenshots.
    const recording = await daemon.store.create({ startedAtMs: Date.now(), status: "ready" });
    expect((await fetch(`${daemon.url}/api/recordings/${recording.id}/image.png`)).status).toBe(404);
    expect((await fetch(`${daemon.url}/api/recordings/${recording.id}/original.png`)).status).toBe(404);
  });

  it("with two profiles of one browser answering, keeps the tab whose window has the keyboard", async () => {
    const at = Date.now();
    let inFront: string | null = "work";
    const profile = (name: string) =>
      browser(() => ({
        tab: { url: `http://${name}.test/`, title: name },
        focused: inFront === name,
        events: [{ kind: "console", level: "error", t: at - 1000, message: `${name} failed` }],
      }));
    const work = await profile("work");
    const personal = await profile("personal");
    try {
      const shoot = async (scope: string) => {
        const meta = await daemon.processed((await take(`?scope=${scope}&capturedAtMs=${at}`)).id);
        const said = (await daemon.store.readEvents(meta.id)).flatMap((e) => (e.kind === "console" ? [e.message] : []));
        return { meta, said: said.sort() };
      };
      const active = await shoot("activeTab");
      expect(active.meta.screenshot?.page?.title).toBe("work");
      expect(active.meta.sources).toHaveLength(1);
      expect(active.said).toEqual(["work failed"]);
      // With Capture Active Tab Only off, every tab is asked for, in both.
      expect((await shoot("allTabs")).said).toEqual(["personal failed", "work failed"]);
      // Neither window had the keyboard when they were asked: both are kept, as in a recording.
      inFront = null;
      expect((await shoot("activeTab")).said).toEqual(["personal failed", "work failed"]);
    } finally {
      // Last in, first out: each waits for the daemon to count as many browsers as before it joined.
      await personal.close();
      await work.close();
    }
  });

  it("publishes the editor's picture and its annotations together, and nothing of a save that fails halfway", async () => {
    const shot = await take("?mode=screen");
    await daemon.processed(shot.id);
    const base = `${daemon.url}/api/recordings/${shot.id}`;
    const annotations: AnnotationsFile = {
      version: 1,
      width: 1200,
      height: 800,
      crop: null,
      items: [{ type: "blur", rect: { x: 10, y: 10, width: 200, height: 40 } }],
    };
    const stored = async () => ({
      annotations: (await (await fetch(`${base}/annotations`)).json()) as AnnotationsFile,
      image: await readFile(daemon.store.file(shot.id, "image.png")),
      screenshot: (await daemon.store.readMeta(shot.id)).screenshot,
    });
    const untouched = await stored();
    expect(untouched.annotations.items).toEqual([]);

    // The annotations arrive first and wait. Then the picture does not arrive: nothing was published.
    const staged = await fetch(`${base}/annotations?staged=1`, { method: "PUT", body: JSON.stringify(annotations) });
    expect(staged.status).toBe(200);
    expect(await stored()).toEqual(untouched);
    expect((await fetch(`${base}/image?annotations=staged`, { method: "PUT", body: Buffer.from("nope") })).status).toBe(400);
    expect(await stored()).toEqual(untouched);

    // The picture arrives: both are published as one.
    const saved = await fetch(`${base}/image?annotations=staged`, { method: "PUT", body: new Uint8Array(flattened) });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as Shot).screenshot).toMatchObject({ width: 600, height: 400, revision: 2, annotated: true });
    const published = await stored();
    expect(published.annotations).toEqual(annotations);
    expect(published.image).toEqual(flattened);

    // A picture that names annotations when none wait is refused and replaces nothing.
    const alone = await fetch(`${base}/image?annotations=staged`, { method: "PUT", body: new Uint8Array(original) });
    expect(alone.status).toBe(409);
    expect(await stored()).toEqual(published);
  });

  it("gives the original to Tape's own readers only, never to a page on another site", async () => {
    const shot = await take("?mode=screen");
    await daemon.processed(shot.id);
    const get = (file: string, headers: Record<string, string> = {}, method = "GET") =>
      new Promise<{ status: number; policy?: string | string[]; bytes: number }>((resolve, reject) => {
        const req = request(`${daemon.url}/api/recordings/${shot.id}/${file}`, { method, headers }, (res) => {
          let bytes = 0;
          res.on("data", (chunk: Buffer) => (bytes += chunk.length));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, policy: res.headers["cross-origin-resource-policy"], bytes }));
        });
        req.on("error", reject);
        req.end();
      });
    // Tape.app's editor sends no Sec-Fetch-Site; the viewer and the address bar say same-origin and none.
    expect(await get("original.png")).toEqual({ status: 200, policy: "same-origin", bytes: original.length });
    expect((await get("original.png", { "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await get("original.png", { "sec-fetch-site": "none" })).status).toBe(200);
    // An <img> on another site, or on another port of localhost, gets nothing of it.
    for (const site of ["cross-site", "same-site"]) {
      const refused = await get("original.png", { "sec-fetch-site": site, "sec-fetch-dest": "image" });
      expect(refused, site).toMatchObject({ status: 403 });
      expect(refused.bytes, site).toBeLessThan(100);
    }
    // A request that names another site as its Origin is refused whatever else it says, as a write would be.
    expect((await get("original.png", { origin: "https://evil.example" })).status).toBe(403);
    expect((await get("original.png", { origin: daemon.url })).status).toBe(200);
    // The flattened picture is served as before, and both answer HEAD like the daemon's other files.
    expect((await get("image.png", { "sec-fetch-site": "cross-site" })).status).toBe(200);
    expect(await get("original.png", {}, "HEAD")).toMatchObject({ status: 200, policy: "same-origin", bytes: 0 });
    expect((await get("image.png", {}, "HEAD")).status).toBe(200);
    expect((await get("original.png", { "sec-fetch-site": "cross-site" }, "HEAD")).status).toBe(403);
  });

  it("never leaves the library a poster of what the picture no longer shows", async () => {
    // Saved before the context is in: the poster of the picture as taken must not land after the edit's.
    const shot = await take("?mode=screen");
    const base = `${daemon.url}/api/recordings/${shot.id}`;
    const poster = daemon.store.file(shot.id, "poster.jpg");
    const narrow = solidPng(300, 400, [30, 200, 30]);
    expect((await fetch(`${base}/image`, { method: "PUT", body: new Uint8Array(narrow) })).status).toBe(200);
    await daemon.processed(shot.id);
    expect(jpegSize(await readFile(poster))).toEqual({ width: 270, height: 360 });

    // A library that reads the new revision asks for the poster once, under that revision's address: when
    // the revision is written, the poster on disk is already the new picture's.
    const update = daemon.store.updateMeta.bind(daemon.store);
    const atRevision: Array<{ width: number; height: number }> = [];
    const spy = vi.spyOn(daemon.store, "updateMeta").mockImplementation(async (id, change) => {
      if (id === shot.id) atRevision.push(jpegSize(await readFile(poster)));
      return update(id, change);
    });
    expect((await fetch(`${base}/image`, { method: "PUT", body: new Uint8Array(solidPng(400, 300, [30, 30, 200])) })).status).toBe(200);
    spy.mockRestore();
    expect(atRevision).toEqual([{ width: 400, height: 300 }]);

    // A picture ffmpeg cannot read (a PNG header and nothing else): no poster can be made of it, and the
    // one on disk shows the picture from before this save.
    expect((await fetch(`${base}/image`, { method: "PUT", body: new Uint8Array(narrow.subarray(0, 40)) })).status).toBe(200);
    expect(existsSync(poster)).toBe(false);
    expect((await fetch(`${base}/poster.jpg`)).status).toBe(404);
  });

  it("list_recordings filters by kind, and search finds a screenshot by its context", async () => {
    const all = text(await call("list_recordings", {}));
    expect(all).toMatch(/tape:\/\/\d+\S*\s+\S+ \S+\s+screenshot\s+ready/);
    const shots = text(await call("list_recordings", { kind: "screenshot" }));
    expect(shots.split("\n").every((l) => /\sscreenshot\s/.test(l))).toBe(true);
    const recordings = text(await call("list_recordings", { kind: "recording" }));
    expect(recordings).not.toMatch(/\sscreenshot\s/);
    expect(recordings).toMatch(/\(id: [a-z0-9]+\)/);
    const found = text(await call("list_recordings", { query: "db timeout", kind: "screenshot" }));
    expect(found).toContain("match: [0:00 #0] console.error: Save failed: db timeout");
  });

  it("follows the same retention setting as recordings", async () => {
    const shot = await take();
    await daemon.processed(shot.id);
    await fetch(`${daemon.url}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retentionDays: 7 }),
    });
    expect(await daemon.applyRetention()).toEqual([]);
    clock = Date.now() + 8 * DAY_MS;
    const gone = await daemon.applyRetention();
    expect(gone).toContain(shot.id);
    expect(await daemon.store.exists(shot.id)).toBe(false);
    expect((await call("get_recording", { recording: shot.ref })).isError).toBe(true);
  });
});

describe("screenshot: the store", () => {
  it("indexes context events before the picture and describes a screenshot with no browser", async () => {
    const at = Date.UTC(2026, 11, 8, 10, 0, 0);
    const meta: RecordingMeta = {
      id: "abcdef1234",
      number: 7,
      kind: "screenshot",
      createdAt: new Date(at).toISOString(),
      startedAtMs: at - 30_000,
      endedAtMs: at,
      status: "ready",
      screenshot: { width: 400, height: 300, capturedAtMs: at, revision: 1, mode: "screen", app: "Finder" },
    };
    const indexed = indexEvents(
      [
        { kind: "console", t: at - 30_000, level: "error", message: "first" },
        { kind: "console", t: at - 90_000, level: "error", message: "before the window" },
      ],
      meta,
    );
    expect(indexed.map((e) => [e.index, e.ms])).toEqual([[0, 0]]);
    const overview = renderScreenshotOverview({ ...meta, startedAtMs: at }, []);
    expect(overview).toContain("# Tape #7 (screenshot)");
    expect(overview).toContain("Screenshot of the whole display, 400×300 px");
    expect(overview).toContain("App in front: Finder.");
    expect(overview).toContain("Browser context: none (no connected browser was in front).");
    expect(overview).not.toContain("## Context at capture time");
  });
});
