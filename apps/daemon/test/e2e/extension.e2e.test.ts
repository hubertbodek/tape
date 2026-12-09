// Loads the real extension into Playwright's Chromium, runs recordings against a test page,
// and checks what reaches the daemon and the MCP tools.
import { copyFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CapturedEvent } from "../../src/core/types.ts";
import { appNameFromPath } from "../../src/daemon/peer.ts";
import { startDaemon } from "../../src/daemon/server.ts";
import { createServer as createMcp } from "../../src/mcp/server.ts";
import { silentVideo } from "../helpers.ts";
import { armed, inWorker, seen, startSession, startSite, stored, until, type Session, type TestSite } from "./setup.ts";

let site: TestSite;
let session: Session;

beforeAll(async () => {
  [site, session] = await Promise.all([startSite(), startSession()]);
}, 60_000);

afterAll(async () => {
  await session?.close();
  site?.close();
});

it("captures network, console, clicks and typing from a real page", async () => {
  const { daemon, context } = session;
  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
  ).json()) as {
    id: string;
    videoPath: string;
    startedAtMs: number;
  };
  // The worker must run the recording before the page loads, or it misses the document and the navigation.
  await until(async () => (await inWorker(session.worker, "recording && recording.id")) === created.id, "the worker to run the recording");

  const page = await context.newPage();
  await page.goto(site.url);
  await armed(session.worker, page, created.id);
  await page.fill("input[name=email]", "ada@example.com");
  await page.fill("input[name=pw]", "hunter22");
  // Clicking a filled password field must not leak its value via click.text.
  await page.click("input[name=pw]");
  await page.click("#save");
  // Stop only once everything checked below reached the daemon: what is still in flight then lands in the
  // daemon's flush window, which a slow runner can outlast.
  const url = (e: CapturedEvent, end: string) => e.kind === "network" && e.url.endsWith(end);
  await stored(
    daemon,
    created.id,
    (e) => url(e, "/api/save") && e.kind === "network" && e.resourceType === "fetch",
    // webRequest's copy of the same request too (its id starts with "w"): the one-request check below proves they merge,
    // and a copy the worker still holds at the stop could miss that window.
    (e) => url(e, "/api/save") && e.kind === "network" && e.requestId.startsWith("w"),
    (e) => url(e, "/api/me") && e.kind === "network" && e.responseBody !== undefined,
    (e) => url(e, "/missing.png"),
    (e) => e.kind === "network" && e.resourceType === "document",
    (e) => e.kind === "navigation",
    (e) => e.kind === "console" && e.level === "error" && e.message.startsWith("Save failed"),
    (e) => e.kind === "console" && e.origin === "exception",
    (e) => e.kind === "console" && e.level === "log",
    (e) => e.kind === "click" && e.text === "Save changes",
    (e) => e.kind === "input" && e.selector.includes("email"),
    (e) => e.kind === "input" && e.selector.includes("pw"),
  );

  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    // Pretend the video started when the recording did and lasted long enough to cover the test.
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  const events = await daemon.store.readEvents(created.id);
  const find = <K extends CapturedEvent["kind"]>(kind: K, pred: (e: Extract<CapturedEvent, { kind: K }>) => boolean) =>
    events.find((e) => e.kind === kind && pred(e as unknown as Extract<CapturedEvent, { kind: K }>)) as unknown as
      | Extract<CapturedEvent, { kind: K }>
      | undefined;

  const save = find("network", (e) => e.url.endsWith("/api/save"));
  expect(save).toMatchObject({
    method: "POST",
    status: 500,
    resourceType: "fetch",
    requestBody: '{"theme":"dark"}',
    responseBody: '{"error":"db timeout"}',
  });
  expect(save!.requestHeaders!.authorization).toBe("[redacted]");

  expect(find("network", (e) => e.url.endsWith("/api/me"))).toMatchObject({
    resourceType: "xhr",
    status: 200,
    responseBody: '{"id":7,"name":"Ada"}',
  });
  expect(find("network", (e) => e.url.endsWith("/missing.png"))).toMatchObject({ status: 404, resourceType: "image" });
  // The webRequest fallback copy of each API call is dropped when the hook reported it.
  expect(events.filter((e) => e.kind === "network" && e.url.endsWith("/api/save"))).toHaveLength(1);
  expect(find("network", (e) => e.resourceType === "document")).toMatchObject({ status: 200 });
  expect(find("navigation", (e) => e.url.startsWith(site.url))).toBeTruthy();

  expect(find("console", (e) => e.level === "error" && e.message.startsWith("Save failed: db timeout"))?.message).toContain('{"code":500}');
  expect(find("console", (e) => e.origin === "exception")?.message).toContain("Boom after save");
  expect(find("console", (e) => e.level === "log")?.message).toBe("me loaded 200");

  expect(find("click", (e) => e.text === "Save changes")?.selector).toBe('button[data-testid="save-button"]');
  expect(find("input", (e) => e.selector.includes("email"))?.value).toBe("ada@example.com");
  expect(find("input", (e) => e.selector.includes("pw"))?.value).toBe("••••••••");
  expect(JSON.stringify(events)).not.toContain("hunter22");

  // And an agent reads it back through MCP.
  const mcp = createMcp(daemon.store);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "e2e", version: "1" });
  await Promise.all([mcp.connect(a), client.connect(b)]);
  const res = (await client.callTool({ name: "get_network", arguments: { recording: created.id, statusCode: ["5xx"] } })) as {
    content: Array<{ text: string }>;
  };
  expect(res.content[0]!.text).toContain("POST " + site.url + "/api/save → 500");
  expect(res.content[0]!.text).toContain('{"error":"db timeout"}');
  await client.close();
  await page.close();
}, 60_000);

it("with the active-tab setting, keeps only the tab in front", async () => {
  const { daemon, context, worker } = session;
  // Which tab the worker thinks is in front decides what it keeps, so each step below waits for the worker to
  // have seen it; a tab switch it hears of late would otherwise move requests across the line.
  const tabId = async (search: string) => {
    let id: number | undefined;
    await until(async () => {
      id = await worker.evaluate(
        async (s) =>
          (
            await (
              globalThis as unknown as { chrome: { tabs: { query(q: object): Promise<{ id: number; url?: string }[]> } } }
            ).chrome.tabs.query({})
          ).find((t) => t.url?.endsWith(s))?.id,
        search,
      );
      return id !== undefined;
    }, `the tab at ${search}`);
    return id!;
  };
  const inFront = (id: number) => until(async () => (await inWorker(worker, "activeTabId")) === id, `tab ${id} in front`);
  /** Until the worker judged both copies of the request (the page hook's and webRequest's), kept or dropped. */
  const judged = (from: string) =>
    until(async () => {
      const calls = (await seen(worker)).filter((c) => c.via === "push" && c.url?.endsWith(`?from=${from}`));
      return calls.length >= 2;
    }, `the worker to judge ?from=${from}`);

  const front = await context.newPage();
  await front.goto(`${site.url}/?tab=front`);
  const frontId = await tabId("?tab=front");
  await inFront(frontId);
  const back = await context.newPage();
  await back.goto(`${site.url}/?tab=back`);
  const backId = await tabId("?tab=back");
  // Seeing back, then front again, means no earlier switch is still on its way to the worker.
  await inFront(backId);
  await front.bringToFront();
  await inFront(frontId);

  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "activeTab" }) })
  ).json()) as {
    id: string;
    videoPath: string;
    startedAtMs: number;
  };
  await armed(worker, front, created.id);
  await armed(worker, back, created.id);
  await back.evaluate(() => fetch("/api/me?from=back"));
  await front.evaluate(() => fetch("/api/me?from=front"));
  await judged("back");
  await judged("front");
  // Switching tabs moves the capture with the user.
  await back.bringToFront();
  await inFront(backId);
  await back.evaluate(() => fetch("/api/me?from=back-after-switch"));
  await front.evaluate(() => fetch("/api/me?from=front-after-switch"));
  await judged("back-after-switch");
  await judged("front-after-switch");
  // A last request from the tab in front: the worker sends what it kept in order, so once this one is stored, so is
  // anything it kept before it. What the worker still holds at the stop could miss the flush window, which would
  // hide a request it wrongly kept.
  await back.evaluate(() => fetch("/api/me?from=last"));
  await stored(
    daemon,
    created.id,
    (e) => e.kind === "tab" && e.tabId === backId,
    (e) => e.kind === "network" && e.url.endsWith("?from=front"),
    (e) => e.kind === "network" && e.url.endsWith("?from=back-after-switch"),
    (e) => e.kind === "network" && e.url.endsWith("?from=last"),
  );

  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  const meta = await daemon.processed(created.id);
  expect(meta.captureScope).toBe("activeTab");
  const events = await daemon.store.readEvents(created.id);
  // The timeline says which tab the user started on and where they switched to.
  const tabs = events.flatMap((e) => (e.kind === "tab" ? [{ search: new URL(e.url).search, initial: !!e.initial }] : []));
  expect(tabs).toEqual([
    { search: "?tab=front", initial: true },
    { search: "?tab=back", initial: false },
  ]);
  const urls = events.flatMap((e) => (e.kind === "network" ? [new URL(e.url).search] : []));
  expect(urls).toContain("?from=front");
  expect(urls).toContain("?from=back-after-switch");
  expect(urls).not.toContain("?from=back");
  expect(urls).not.toContain("?from=front-after-switch");
  await front.close();
  await back.close();
}, 60_000);

it("gives a screenshot the page's recent errors, though nothing was recording", async () => {
  const { daemon, context } = session;
  const front = await context.newPage();
  await front.goto(`${site.url}/?tab=shot-front`);
  const back = await context.newPage();
  await back.goto(`${site.url}/?tab=shot-back`);
  await back.evaluate(() => console.error("noise from the tab behind"));
  await front.bringToFront();
  // No recording runs: the failed POST, the console error and the uncaught exception stay in the page.
  await front.click("#save");
  await front.waitForTimeout(800);
  expect(daemon.active()).toBeNull();

  const take = async (scope: string) => {
    const res = await fetch(`${daemon.url}/api/screenshots?mode=window&scope=${scope}&capturedAtMs=${Date.now()}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(await front.screenshot()),
    });
    expect(res.status).toBe(201);
    const meta = await daemon.processed(((await res.json()) as { id: string }).id);
    return { meta, events: await daemon.store.readEvents(meta.id) };
  };

  const { meta, events } = await take("activeTab");
  expect(meta).toMatchObject({ kind: "screenshot", status: "ready", captureScope: "activeTab" });
  expect(meta.screenshot?.page?.url).toBe(`${site.url}/?tab=shot-front`);
  expect(meta.sources).toHaveLength(1);
  const consoleLines = events.flatMap((e) => (e.kind === "console" ? [`${e.level}: ${e.message}`] : []));
  expect(consoleLines.some((l) => l.startsWith("error: Save failed: db timeout"))).toBe(true);
  expect(consoleLines.some((l) => l.includes("Boom after save"))).toBe(true);
  // Only errors and warnings are context, and only from the tab in front.
  expect(consoleLines.some((l) => l.includes("me loaded"))).toBe(false);
  expect(consoleLines.some((l) => l.includes("noise from the tab behind"))).toBe(false);
  const failed = events.flatMap((e) => (e.kind === "network" ? [e] : []));
  expect(failed.find((e) => e.url.endsWith("/api/save"))).toMatchObject({
    method: "POST",
    status: 500,
    resourceType: "fetch",
    requestBody: '{"theme":"dark"}',
    responseBody: '{"error":"db timeout"}',
    requestHeaders: { authorization: "[redacted]" },
  });
  // The failed image comes from the service worker's own list, one per tab: only the front tab's is here.
  expect(failed.filter((e) => e.url.endsWith("/missing.png"))).toMatchObject([{ status: 404, resourceType: "image" }]);
  expect(failed.some((e) => e.url.endsWith("/api/me"))).toBe(false);
  expect(events.filter((e) => e.kind === "tab")).toMatchObject([{ url: `${site.url}/?tab=shot-front`, initial: true }]);
  expect(JSON.stringify(events)).not.toContain("secret-token");

  // With Capture Active Tab Only off, the other tabs' errors come along, as in a recording.
  const all = await take("allTabs");
  expect(all.events.some((e) => e.kind === "console" && e.message.includes("noise from the tab behind"))).toBe(true);
  expect(all.events.some((e) => e.kind === "console" && e.message.startsWith("Save failed"))).toBe(true);
  expect(all.events.filter((e) => e.kind === "network" && e.url.endsWith("/missing.png"))).toHaveLength(2);
  await front.close();
  await back.close();
}, 60_000);

// Naming the browser by its app bundle is macOS-only (peer.ts asks lsof for the socket's owner); CI runs it in the
// `browser naming (macOS)` job.
it.runIf(process.platform === "darwin")("names the browser by the app it runs as, not only by what the extension reports", async () => {
  // Playwright's Chromium reports the "Chromium" brand; its app bundle is named otherwise.
  const app = appNameFromPath(chromium.executablePath());
  expect(app).toBeTruthy();
  expect(session.daemon.extensions()[0]!.name).toMatch(new RegExp(`^${app} \\d+$`));
});

/** sw.js's buffer, for the code below that runs in the service worker. */
declare const buffer: Array<{ message?: string }>;

it("stores an event the worker still holds when the recording stops", async () => {
  const { daemon, context, worker } = session;
  const page = await context.newPage();
  await page.goto(site.url);
  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
  ).json()) as { id: string; videoPath: string; startedAtMs: number };
  await armed(worker, page, created.id);

  // sw.js sends its buffer on a 300 ms timer a test cannot stop, so an event that reaches the buffer on its own
  // is sometimes sent before the stop arrives. The worker's `push` keeps the page's last event back here, and it
  // goes into the buffer when the stop reaches `setRecording`: the worker holds it at every stop.
  type WorkerScope = {
    push(e: { message?: string }): void;
    setRecording(r: object | null): Promise<void>;
    lastMoment: Promise<void>;
  };
  await worker.evaluate(() => {
    const g = globalThis as unknown as WorkerScope;
    const { push, setRecording } = g;
    let last: { message?: string } | undefined;
    g.lastMoment = new Promise((resolve) => {
      g.push = (e) => {
        if (e.message !== "last moment") return push(e);
        last = e;
        resolve();
      };
    });
    g.setRecording = (r) => {
      if (r) return setRecording(r);
      Object.assign(g, { push, setRecording });
      if (last) buffer.push(last);
      return setRecording(null);
    };
  });
  await copyFile(silentVideo(), created.videoPath);
  await page.evaluate(() => console.error("last moment"));
  await worker.evaluate(() => (globalThis as unknown as WorkerScope).lastMoment);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  // events.jsonl itself: the indexed read keeps only what falls inside the video.
  const events = await daemon.store.readRawEvents(created.id);
  expect(events.some((e) => e.kind === "console" && e.message === "last moment")).toBe(true);
  await page.close();
});

it("reconnects within seconds when the daemon restarts", async () => {
  const { port, store } = session.daemon;
  const { worker } = session;
  type Alarms = { chrome: { alarms: { clear(n: string): Promise<boolean>; create(n: string, o: object): Promise<void> } } };
  // The extension's alarm alone would take up to 30 s. Without it only the quick retry can bring the socket
  // back, which proves the retry without timing it against a clock a loaded runner slows down.
  await worker.evaluate(() => (globalThis as unknown as Alarms).chrome.alarms.clear("tape-reconnect"));
  try {
    await session.daemon.close();
    await until(() => inWorker<boolean>(worker, "ws === null"), "the worker to see the socket close");
    session.daemon = await startDaemon({ store, port, process: { transcribe: false }, flushMs: 800, log: () => {} });
    const restarted = session.daemon;
    await until(() => restarted.extensions().length > 0, "the extension to reconnect");
  } finally {
    await worker.evaluate(() => (globalThis as unknown as Alarms).chrome.alarms.create("tape-reconnect", { periodInMinutes: 0.5 }));
  }

  // Connected is not enough: a recording on the restarted daemon must still receive the page's events.
  const { daemon, context } = session;
  const page = await context.newPage();
  await page.goto(site.url);
  const created = (await (
    await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
  ).json()) as { id: string; videoPath: string; startedAtMs: number };
  await armed(worker, page, created.id);
  await page.evaluate(() => fetch("/api/me?from=after-restart"));
  await stored(
    daemon,
    created.id,
    (e) => e.kind === "network" && e.url.endsWith("/api/me?from=after-restart") && e.resourceType === "fetch",
  );
  await copyFile(silentVideo(), created.videoPath);
  await fetch(`${daemon.url}/api/recordings/${created.id}/stop`, {
    method: "POST",
    body: JSON.stringify({ startedAtMs: created.startedAtMs }),
  });
  await daemon.processed(created.id);
  const events = await daemon.store.readEvents(created.id);
  expect(events.filter((e) => e.kind === "network" && e.url.endsWith("/api/me?from=after-restart"))).toHaveLength(1);
  await page.close();
}, 60_000);
