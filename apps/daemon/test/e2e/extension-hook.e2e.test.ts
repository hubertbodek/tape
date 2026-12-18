// Extension page-hook edge cases: late injection into already-open tabs, XHRs opened while idle,
// and Server-Sent Events and WebSockets.
import { cp, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { IndexedEvent, NetworkEvent } from "../../src/core/types.ts";
import { silentVideo } from "../helpers.ts";
import {
  armed,
  EXTENSION_SRC,
  extensionWorker,
  noPlaywrightTimeouts,
  seen,
  startSession,
  startSite,
  stored,
  until,
  watch,
  type Session,
  type TestSite,
} from "./setup.ts";

let site: TestSite;
let session: Session;
let streams: StreamSite;

beforeAll(async () => {
  site = await startSite();
  session = await startSession();
  streams = await startStreamSite();
}, 60_000);

afterAll(async () => {
  await session?.close();
  site?.close();
  await streams?.close();
});

interface StreamSite {
  url: string;
  /** Requests to /sse/endless whose connection the browser has closed. */
  endlessClosed(): number;
  close(): Promise<void>;
}

/** A page's backend with an SSE endpoint, an endless SSE stream and a WebSocket echo server. */
async function startStreamSite(): Promise<StreamSite> {
  const compatPage = await readFile(join(import.meta.dirname, "fixtures", "stream-compat.html"), "utf8");
  let closed = 0;
  const sse = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  const server: Server = createServer((req, res) => {
    if (req.url === "/sse") {
      sse(res);
      res.write(": comment\n\nretry: 60000\n\n");
      res.write('data: {"n":1}\n\n');
      res.write('event: update\nid: 7\ndata: {"n":2}\n\n');
      res.write("data: line one\ndata: line two\n\n");
      return setTimeout(() => res.end("event: done\ndata: bye\n\n"), 200);
    }
    if (req.url === "/sse/endless") {
      sse(res);
      let n = 0;
      const timer = setInterval(() => res.write(`data: tick ${++n}\n\n`), 50);
      res.on("close", () => {
        clearInterval(timer);
        closed++;
      });
      return;
    }
    if (req.url === "/fail/endless") {
      // An error whose body never ends, as a proxy's error page streamed in pieces would be.
      res.writeHead(500, { "content-type": "text/plain" });
      const timer = setInterval(() => res.write("x".repeat(4096)), 10);
      return res.on("close", () => clearInterval(timer));
    }
    if (req.url === "/fail/stalled") {
      // An error that sends a little and then nothing.
      res.writeHead(500, { "content-type": "text/plain" });
      return res.write("upstream said: ");
    }
    if (req.url === "/gone.png") {
      res.writeHead(404);
      return res.end();
    }
    if (req.url === "/compat") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(compatPage);
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Streams</title><h1>Streams</h1>");
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("message", (data, isBinary) => {
      if (isBinary) socket.send(Buffer.from([1, 2, 3, 4, 5]));
      else if (String(data) === "bye") socket.close(4000, "client said bye");
      else socket.send(`echo ${data}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  return {
    url,
    endlessClosed: () => closed,
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => r());
      }),
  };
}

async function record(scope: "allTabs" | "activeTab" = "allTabs") {
  const { daemon } = session;
  return (await (
    await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: scope }) })
  ).json()) as {
    id: string;
    videoPath: string;
    startedAtMs: number;
  };
}

async function stop(created: { id: string; videoPath: string; startedAtMs: number }): Promise<IndexedEvent[]> {
  const { daemon } = session;
  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  return daemon.store.readEvents(created.id);
}

/** The relay hears of the recording from the service worker and tells the page hook within a few hundred ms. */
const hookEnabled = (page: Page) => page.waitForTimeout(800);

it("captures a tab whose page was loaded before the extension could hook it", async () => {
  // A copy of the extension without manifest content scripts: the only way into the page is the
  // injection the service worker does when a recording starts. That is the situation of a tab
  // that was open before the extension was installed. It joins the session's daemon as a second
  // client, so the recording start must reach both extensions.
  const { daemon } = session;
  const work = await mkdtemp(join(tmpdir(), "tape-ext-noscripts-"));
  let ctx: BrowserContext | undefined;
  try {
    const ext = join(work, "ext");
    await cp(EXTENSION_SRC, ext, { recursive: true });
    const manifest = JSON.parse(await readFile(join(ext, "manifest.json"), "utf8"));
    delete manifest.content_scripts;
    await writeFile(join(ext, "manifest.json"), JSON.stringify(manifest));
    // The worker also injects into open tabs on install. Here the tab opens while the worker is still
    // starting, so that injection lands before or after page.goto depending on the machine's speed
    // (after it on CI). Take it out so only the recording start can hook the page.
    const sw = (await readFile(join(ext, "sw.js"), "utf8")).replaceAll("47823", String(daemon.port));
    const installInjection = 'await chrome.storage.local.remove("recording");\n  await injectOpenTabs();\n';
    expect(sw.split(installInjection)).toHaveLength(2); // exactly once: setRecording's injection must stay
    await writeFile(join(ext, "sw.js"), sw.replace(installInjection, 'await chrome.storage.local.remove("recording");\n'));

    // Counted before launch: the new worker may connect before launchPersistentContext returns.
    const before = daemon.extensions().length;
    ctx = await chromium.launchPersistentContext(join(work, "profile"), {
      channel: "chromium",
      headless: true,
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    });
    noPlaywrightTimeouts(ctx);
    const worker = await extensionWorker(ctx);
    await watch(worker);
    const page = await ctx.newPage();
    await page.goto(site.url);
    expect(await page.evaluate(() => "__tapeHooked" in window)).toBe(false);
    await until(() => daemon.extensions().length > before, "the second extension to connect");

    const created = (await (
      await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
    ).json()) as {
      id: string;
      videoPath: string;
      startedAtMs: number;
    };
    await armed(worker, page, created.id); // the injection the recording start does, hook and relay
    expect(await page.evaluate(() => "__tapeHooked" in window)).toBe(true);
    await page.click("#save"); // same document as before: no reload
    // Stop once what is checked below reached the daemon, not after a guess at how long that takes.
    await stored(
      daemon,
      created.id,
      (e) => e.kind === "network" && e.url.endsWith("/api/save") && e.resourceType === "fetch",
      (e) => e.kind === "click" && e.text === "Save changes",
      (e) => e.kind === "console" && e.message.includes("Boom after save"),
    );
    await copyFile(silentVideo(), created.videoPath);
    await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
      method: "POST",
      body: JSON.stringify({ startedAtMs: created.startedAtMs }),
    });
    await daemon.processed(created.id);
    const events = await daemon.store.readEvents(created.id);
    const save = events.filter((e) => e.kind === "network" && e.url.endsWith("/api/save"));
    expect(save).toHaveLength(1);
    expect(save[0]).toMatchObject({ status: 500, responseBody: '{"error":"db timeout"}' });
    expect(events.some((e) => e.kind === "click" && e.text === "Save changes")).toBe(true);
    expect(events.some((e) => e.kind === "console" && e.message.includes("Boom after save"))).toBe(true);
  } finally {
    await ctx?.close();
    await rm(work, { recursive: true, force: true });
  }
}, 60_000);

it("captures an XHR opened while idle and sent after recording starts", async () => {
  const { daemon, context, worker } = session;
  const page = await context.newPage();
  await page.goto(site.url);
  // Open the XHR before recording starts; send it only after recording starts.
  await page.evaluate(() => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/api/me");
    (window as unknown as { __idleXhr: XMLHttpRequest }).__idleXhr = xhr;
  });

  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
  ).json()) as {
    id: string;
    videoPath: string;
    startedAtMs: number;
  };
  await armed(worker, page, created.id);
  await page.evaluate(() => (window as unknown as { __idleXhr: XMLHttpRequest }).__idleXhr.send());
  await stored(
    daemon,
    created.id,
    (e) => e.kind === "network" && e.url.endsWith("/api/me") && e.resourceType === "xhr" && !!e.responseBody,
  );

  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  const events = await daemon.store.readEvents(created.id);
  const idleXhr = events.find((e) => e.kind === "network" && e.url.endsWith("/api/me"));
  expect(idleXhr).toMatchObject({
    resourceType: "xhr",
    status: 200,
    responseBody: '{"id":7,"name":"Ada"}',
  });

  // Reusing the same XHR object while idle must not trigger a stale loadend listener in a later recording.
  // Both requests finish before that recording starts, in the page and in the worker: a webRequest report
  // the worker got only after the start would be captured by design, and fail this for the wrong reason.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const xhr = (window as unknown as { __idleXhr: XMLHttpRequest }).__idleXhr;
        xhr.open("GET", "/api/me?reused");
        xhr.addEventListener("loadend", resolve, { once: true });
        xhr.send();
      }),
  );
  const finished = (end: string) => async () => (await seen(worker)).some((c) => c.via === "webRequest" && c.url?.endsWith(end));
  await until(finished("/api/me"), "the worker to see the first request finish");
  await until(finished("/api/me?reused"), "the worker to see the reused request finish");
  const second = (await (
    await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
  ).json()) as { id: string; videoPath: string; startedAtMs: number };
  await armed(worker, page, second.id);
  // A last event from the page: once it is stored, so is anything the hook reported before it. What the worker
  // still holds at the stop could miss the daemon's flush window, which would hide a stale report.
  await page.evaluate(() => console.log("tape-e2e-last"));
  await stored(daemon, second.id, (e) => e.kind === "console" && e.message.includes("tape-e2e-last"));
  await copyFile(silentVideo(), second.videoPath);
  await fetch(`${daemon.url}/api/recordings/${second.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: second.startedAtMs }),
  });
  await daemon.processed(second.id);
  // The raw events: reading through the index drops events stamped well before the recording, as a stale report would be.
  const secondEvents = await daemon.store.readRawEvents(second.id);
  expect(secondEvents.filter((e) => e.kind === "network")).toHaveLength(0);
  await page.close();
}, 60_000);

it("captures Server-Sent Events and WebSocket messages without changing what the page reads", async () => {
  const page = await session.context.newPage();
  await page.goto(streams.url);

  // Idle: sockets and event sources are the browser's own objects, with nothing of Tape's on them.
  const idle = await page.evaluate(() => {
    const ws = new WebSocket(`ws://${location.host}/`);
    const es = new EventSource("/sse");
    const own = [Object.getOwnPropertyNames(ws), Object.getOwnPropertyNames(es)];
    ws.close();
    es.close();
    return { own, isWs: ws instanceof WebSocket, isEs: es instanceof EventSource, constant: WebSocket.OPEN };
  });
  expect(idle).toEqual({ own: [[], []], isWs: true, isEs: true, constant: 1 });

  const created = await record();
  await hookEnabled(page);

  const got = await page.evaluate(async () => {
    const out: { es: string[]; fetch: string; ws: string[]; endless: string[] } = { es: [], fetch: "", ws: [], endless: [] };
    // EventSource with a named event the page listens for, ended by the server's "done" event.
    await new Promise<void>((resolve) => {
      const es = new EventSource("/sse");
      es.onmessage = (e) => out.es.push(e.data);
      es.addEventListener("update", (e) => out.es.push(`update ${(e as MessageEvent).data} id=${(e as MessageEvent).lastEventId}`));
      es.addEventListener("done", () => {
        es.close();
        resolve();
      });
    });
    // fetch reading the same stream as text, to its end.
    const res = await fetch("/sse");
    out.fetch = await res.text();
    if (!(res instanceof Response) || res.url !== `${location.origin}/sse` || res.headers.get("content-type") !== "text/event-stream") {
      throw new Error(`response changed: ${res.url} ${res.type}`);
    }
    // An endless stream the page cancels after three chunks: the cancel must reach the network.
    const reader = (await fetch("/sse/endless")).body!.getReader();
    const decoder = new TextDecoder();
    while (out.endless.length < 3) out.endless.push(decoder.decode((await reader.read()).value));
    await reader.cancel();
    // A WebSocket: text both ways, a binary frame each way, then a close the server starts.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://${location.host}/chat`);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        ws.send("hello");
        ws.send(new Uint8Array([9, 9, 9]));
        ws.send("bye");
      };
      ws.onmessage = (e) => out.ws.push(typeof e.data === "string" ? e.data : `binary ${(e.data as ArrayBuffer).byteLength}`);
      ws.onclose = (e) => {
        out.ws.push(`close ${e.code} ${e.reason}`);
        resolve();
      };
    });
    return out;
  });
  expect(got.es).toEqual(['{"n":1}', 'update {"n":2} id=7', "line one\nline two"]);
  expect(got.fetch).toContain('event: update\nid: 7\ndata: {"n":2}');
  expect(got.fetch.endsWith("event: done\ndata: bye\n\n")).toBe(true);
  expect(got.endless.join("")).toContain("tick 1");
  expect(got.ws).toEqual(["echo hello", "binary 5", "close 4000 client said bye"]);
  await expect.poll(() => streams.endlessClosed(), { timeout: 5000 }).toBeGreaterThan(0);

  await page.waitForTimeout(1500); // the hook's and relay's batches
  const events = await stop(created);
  const find = (pred: (e: NetworkEvent) => boolean) => {
    const found = events.filter((e): e is IndexedEvent & NetworkEvent => e.kind === "network" && pred(e));
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  const es = find((e) => e.resourceType === "eventsource");
  expect(es).toMatchObject({ url: `${streams.url}/sse`, status: 200, stream: { total: 4, closeReason: "closed by the page" } });
  expect(es.stream!.messages.filter((m) => m.dir === "in").map((m) => [m.event, m.id, m.data])).toEqual([
    ["message", undefined, '{"n":1}'],
    ["update", "7", '{"n":2}'],
    ["message", "7", "line one\nline two"], // the last event id carries over, as the page sees it
    ["done", "7", "bye"],
  ]);

  const sse = find((e) => e.resourceType === "fetch" && e.url === `${streams.url}/sse`);
  expect(sse).toMatchObject({ status: 200, mimeType: "text/event-stream", stream: { total: 4 } });
  expect(sse.stream!.closedAt).toBeDefined();
  expect(sse.stream!.messages.filter((m) => m.dir === "in").map((m) => m.event)).toEqual(["message", "update", "message", "done"]);

  const endless = find((e) => e.url === `${streams.url}/sse/endless`);
  expect(endless.stream!.total).toBeGreaterThanOrEqual(3);
  expect(endless.stream!.closeReason).toBe("cancelled");

  const ws = find((e) => e.resourceType === "websocket" && e.url.endsWith("/chat"));
  expect(ws).toMatchObject({ status: 101, stream: { closeCode: 4000, closeReason: "client said bye" } });
  expect(ws.error).toBeUndefined();
  expect(ws.stream!.messages.map((m) => `${m.dir} ${m.data}`)).toEqual([
    "info ",
    "out hello",
    "out [binary, 3 B]",
    "out bye",
    "in echo hello",
    "in [binary, 5 B]",
    "info 4000 client said bye",
  ]);
  // Sockets opened while idle were never recorded.
  expect(events.filter((e) => e.kind === "network" && e.url === `ws://${new URL(streams.url).host}/`)).toHaveLength(0);

  // After the recording, a socket opened during it is the browser's own object again.
  const after = await page.evaluate(async () => {
    const ws = new WebSocket(`ws://${location.host}/`);
    await new Promise((r) => (ws.onopen = r));
    const own = Object.getOwnPropertyNames(ws);
    ws.close();
    return own;
  });
  expect(after).toEqual([]);
  await page.close();
}, 60_000);

it("keeps an endless stream under its caps and tells how much it dropped", async () => {
  const page = await session.context.newPage();
  await page.goto(streams.url);
  const created = await record();
  await hookEnabled(page);
  // 700 messages of 1 KB on one socket: over the 500-message cap.
  await page.evaluate(async () => {
    const ws = new WebSocket(`ws://${location.host}/flood`);
    await new Promise((r) => (ws.onopen = r));
    const kb = "k".repeat(1024);
    for (let i = 0; i < 700; i++) ws.send(`${i} ${kb}`);
    await new Promise((r) => setTimeout(r, 1500));
    ws.close(1000, "done");
    await new Promise((r) => (ws.onclose = r));
  });
  await page.waitForTimeout(1500);
  const events = await stop(created);
  const ws = events.find((e): e is IndexedEvent & NetworkEvent => e.kind === "network" && e.url.endsWith("/flood"))!;
  const kept = ws.stream!.messages.filter((m) => m.dir !== "info");
  // 256 KB of messages about 1 KB each, then only counted; the open and close notes stay.
  expect(kept.length).toBeGreaterThan(240);
  expect(kept.reduce((n, m) => n + m.data.length, 0)).toBeLessThanOrEqual(256 * 1024);
  expect(kept[0]!.data.startsWith("0 ")).toBe(true);
  expect(ws.stream!.messages.map((m) => m.event).filter(Boolean)).toEqual(["open", "close"]);
  expect(ws.stream).toMatchObject({ total: 1400, dropped: 1400 - kept.length, closeCode: 1000, closeReason: "done" });
  await page.close();
}, 60_000);

it("leaves the page's own socket code working, idle, while recording and after", async () => {
  const page = await session.context.newPage();
  await page.goto(`${streams.url}/compat`);
  const compat = <T>(fn: "identity" | "patterns" | "after") =>
    page.evaluate((name) => (window as unknown as { compat: Record<string, () => T> }).compat[name]!(), fn);

  // What the same page sees with no extension at all.
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
  });
  let without: { identity: unknown; patterns: unknown; after: unknown };
  try {
    const plain = await browser.newPage();
    await plain.goto(`${streams.url}/compat`);
    const run = (name: string) =>
      plain.evaluate((n) => (window as unknown as { compat: Record<string, () => unknown> }).compat[n]!(), name);
    without = {
      identity: await run("identity"),
      patterns: await run("patterns"),
      after: await run("after"),
    };
  } finally {
    await browser.close();
  }
  expect(without).toEqual({
    identity: {
      wsCtor: true,
      wsProtoCtor: true,
      esCtor: true,
      esProtoCtor: true,
      rebuilt: true,
      native: true,
      own: [[], []],
    },
    patterns: { patched: 1, ownWhileOpen: [], headers: "TypeError" },
    after: {
      countingOwn: ["send", "sent"],
      sent: 2,
      esOwn: ["close"],
      closedByPage: 1,
    },
  });

  expect(await compat("identity")).toEqual(without.identity);
  const created = await record();
  await hookEnabled(page);
  expect(await compat("identity")).toEqual(without.identity);
  expect(await compat("patterns")).toEqual(without.patterns);
  await page.waitForTimeout(1500);
  const events = await stop(created);
  await page.waitForTimeout(300); // the relay tells the hook the recording stopped
  expect(await compat("after")).toEqual(without.after);

  // The subclass's own send still goes through Tape while recording.
  const sockets = events.filter((e): e is IndexedEvent & NetworkEvent => e.kind === "network" && e.resourceType === "websocket");
  const sent = sockets.flatMap((e) => e.stream!.messages.filter((m) => m.dir === "out").map((m) => m.data));
  expect(sent).toEqual(expect.arrayContaining(["from subclass", "through the patch"]));
  await page.close();
}, 60_000);

it("keeps real failures for a screenshot, without running the page's code or reading what it left unread", async () => {
  const { daemon, context, worker } = session;
  const page = await context.newPage();
  await page.goto(streams.url);
  await page.bringToFront();
  expect(daemon.active()).toBeNull();

  const seenByPage = await page.evaluate(async (otherSite) => {
    // Not failures: an opaque response has status 0, and so has a request the page aborted.
    const opaque = await fetch(`${otherSite}/api/me?opaque`, { mode: "no-cors" });
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "/sse/endless");
      xhr.onreadystatechange = () => xhr.readyState === 2 && xhr.abort();
      xhr.onloadend = resolve;
      xhr.send();
    });
    // An abort with the page's own reason rejects with that reason, and has not failed either.
    const leaving = new AbortController();
    const cancelled = fetch("/sse/endless?left", { signal: leaving.signal }).catch((reason) => reason);
    leaving.abort("left the page");
    const reason = await cancelled;
    // Failures the page does not read: a body that never ends, and one that stalls.
    const failed = await fetch("/fail/endless");
    await fetch("/fail/stalled");
    // Logging an object must not run its getters or its toJSON.
    let ran = 0;
    const state = {
      code: 500,
      get live() {
        ran++;
        return 1;
      },
      toJSON() {
        ran++;
        return {};
      },
      nested: { deep: true },
      list: [1, 2, 3],
      text: "y".repeat(500),
    };
    console.warn("Save failed", state);
    console.warn("bad buffer", new Float32Array(4_000_000), new Map([["a", 1]]));
    // Nor a subclass's own size or length, nor the stack of a thrown object that is no Error.
    class Counted extends Map<string, number> {
      get size() {
        ran++;
        return 7;
      }
    }
    class Samples extends Float32Array {
      get length() {
        ran++;
        return 9;
      }
    }
    console.warn("subclasses", new Counted([["a", 1]]), new Samples(2));
    await new Promise((resolve) => {
      window.addEventListener("error", resolve, { once: true });
      setTimeout(() => {
        throw {
          code: 7,
          get stack() {
            ran++;
            return "the page's own";
          },
        };
      });
    });
    await new Promise((resolve) => {
      const img = new Image();
      img.onerror = resolve;
      img.src = "/gone.png";
      document.body.append(img);
    });
    return { opaque: opaque.type, reason, status: failed.status, ran };
  }, site.url);
  expect(seenByPage).toEqual({ opaque: "opaque", reason: "left the page", status: 500, ran: 0 });

  // The page hook answers the snapshot request with what it keeps; the page itself can ask.
  await page.waitForFunction(() => {
    let kept: Array<{ url?: string }> = [];
    const take = (e: Event) => (kept = JSON.parse((e as CustomEvent<string>).detail));
    window.addEventListener("__tape_snapshot", take);
    window.dispatchEvent(new CustomEvent("__tape_snapshot_req"));
    window.removeEventListener("__tape_snapshot", take);
    return ["/fail/endless", "/fail/stalled"].every((path) => kept.some((e) => e.url?.endsWith(path)));
  });
  // recentFailed is a top-level const of the service worker's script, which evaluate reads by name.
  const loads = () => worker.evaluate<number>("[...recentFailed.values()].flat().filter((e) => e.url.endsWith('/gone.png')).length");
  await until(async () => (await loads()) === 1, "the failed image to reach the service worker");

  const take = async () => {
    const res = await fetch(`${daemon.url}/api/screenshots?mode=window&scope=activeTab&capturedAtMs=${Date.now()}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(await page.screenshot()),
    });
    expect(res.status).toBe(201);
    const meta = await daemon.processed(((await res.json()) as { id: string }).id);
    return daemon.store.readEvents(meta.id);
  };
  const events = await take();
  const failed = events.flatMap((e) => (e.kind === "network" ? [e] : []));
  expect(failed.map((e) => new URL(e.url).pathname + new URL(e.url).search).sort()).toEqual([
    "/fail/endless",
    "/fail/stalled",
    "/gone.png",
  ]);
  // A body that stalls is kept with what had arrived.
  expect(failed.find((e) => e.url.endsWith("/fail/stalled"))).toMatchObject({
    status: 500,
    responseBody: "upstream said: ",
    responseBodyTruncated: true,
  });
  // Only the start of the endless body was read: what a screenshot keeps of it.
  const endless = failed.find((e) => e.url.endsWith("/fail/endless"));
  expect(endless).toMatchObject({ status: 500, resourceType: "fetch", responseBodyTruncated: true });
  expect(endless?.responseBody).toBe("x".repeat(20_000));
  expect(events.flatMap((e) => (e.kind === "console" ? [`${e.level}: ${e.message}`] : []))).toEqual([
    `warn: Save failed {"code":500,"live":[getter],"toJSON":[function toJSON],"nested":[Object],"list":[Array(3)],"text":"${"y".repeat(200)}…"}`,
    "warn: bad buffer [Float32Array(4000000)] [Map(1)]",
    "warn: subclasses [Map(1)] [Float32Array(2)]",
    'error: {"code":7,"stack":[getter]}',
  ]);

  // The tab moves on to another page: what failed to load on the last one is not this page's context.
  await page.goto(`${streams.url}/?next`);
  expect(await loads()).toBe(0);
  expect((await take()).filter((e) => e.kind === "network")).toEqual([]);
  await page.close();
}, 60_000);
