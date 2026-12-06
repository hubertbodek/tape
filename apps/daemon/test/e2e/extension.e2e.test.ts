// Loads the real extension into Playwright's Chromium, runs a recording against a test page,
// and checks what reaches the daemon and the MCP tools.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { cp, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium, type BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UNPACKED_EXTENSION_ID } from "../../src/core/extension.ts";
import { DEFAULT_EXTENSION_SRC, packExtension } from "../../../../scripts/pack-extension.mts";
import { RecordingStore } from "../../src/core/store.ts";
import type { CapturedEvent } from "../../src/core/types.ts";
import { appNameFromPath } from "../../src/daemon/peer.ts";
import { startDaemon, type Daemon } from "../../src/daemon/server.ts";
import { createServer as createMcp } from "../../src/mcp/server.ts";
import { silentVideo } from "../helpers.ts";

const PAGE = `<!doctype html><html><body>
<h1>Settings</h1>
<input name="email" placeholder="Email">
<input type="password" name="pw">
<button id="save" data-testid="save-button">Save changes</button>
<img src="/missing.png">
<script>
  document.getElementById('save').addEventListener('click', async () => {
    const res = await fetch('/api/save', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' }, body: JSON.stringify({ theme: 'dark' }) });
    const body = await res.json();
    console.error('Save failed:', body.error, { code: res.status });
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/me');
    xhr.onload = () => { console.log('me loaded', xhr.status); setTimeout(() => { throw new Error('Boom after save'); }, 0); };
    xhr.send();
  });
</script></body></html>`;

const EXTENSION_SRC = join(import.meta.dirname, "..", "..", "..", "extension");

let site: Server;
let siteUrl: string;

interface Session {
  daemon: Daemon;
  context: BrowserContext;
  close(): Promise<void>;
}

/** Starts an isolated daemon and a Chromium context with the unpacked extension pointed at it. */
async function startSession(): Promise<Session> {
  const work = await mkdtemp(join(tmpdir(), "tape-e2e-"));
  let daemon: Daemon | undefined;
  let context: BrowserContext | undefined;
  try {
    daemon = await startDaemon({
      store: new RecordingStore(join(work, "home")),
      port: 0,
      process: { transcribe: false },
      flushMs: 800,
      log: () => {},
    });
    const ext = join(work, "ext");
    await cp(EXTENSION_SRC, ext, { recursive: true });
    const sw = join(ext, "sw.js");
    await writeFile(sw, (await readFile(sw, "utf8")).replaceAll("47823", String(daemon.port)));

    context = await chromium.launchPersistentContext(join(work, "profile"), {
      channel: "chromium",
      headless: true,
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    });
    if (!context.serviceWorkers().length) await context.waitForEvent("serviceworker");
    const end = Date.now() + 15_000;
    while (daemon.extensions().length === 0) {
      if (Date.now() > end) throw new Error("extension never connected to the daemon");
      await new Promise((r) => setTimeout(r, 100));
    }
    const session: Session = {
      daemon,
      context,
      async close() {
        try {
          await session.context.close();
        } finally {
          try {
            await session.daemon.close();
          } finally {
            await rm(work, { recursive: true, force: true });
          }
        }
      },
    };
    return session;
  } catch (err) {
    await context?.close();
    await daemon?.close();
    await rm(work, { recursive: true, force: true });
    throw err;
  }
}

beforeAll(async () => {
  // Build the shared fixture video once before parallel tests copy it.
  silentVideo();
  site = createServer((req, res) => {
    if (req.url === "/api/save") {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "db timeout" }));
    }
    if (req.url === "/api/me") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: 7, name: "Ada" }));
    }
    if (req.url === "/missing.png") {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const addr = site.address();
  siteUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
}, 60_000);

afterAll(async () => {
  site?.close();
});

describe.concurrent("extension e2e", () => {
  it("captures an XHR opened while idle and sent after recording starts", async () => {
    const session = await startSession();
    try {
      const { daemon, context } = session;
      const page = await context.newPage();
      await page.goto(siteUrl);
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
      await page.waitForTimeout(500);
      await page.evaluate(() => (window as unknown as { __idleXhr: XMLHttpRequest }).__idleXhr.send());
      await page.waitForTimeout(1200);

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
      await page.evaluate(() => {
        const xhr = (window as unknown as { __idleXhr: XMLHttpRequest }).__idleXhr;
        xhr.open("GET", "/api/me");
        xhr.send();
      });
      await page.waitForTimeout(400);
      const second = (await (
        await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
      ).json()) as { id: string; videoPath: string; startedAtMs: number };
      await page.waitForTimeout(400);
      await copyFile(silentVideo(), second.videoPath);
      await fetch(`${daemon.url}/api/recordings/${second.id}/stop`, {
        method: "POST",
        body: JSON.stringify({ startedAtMs: second.startedAtMs }),
      });
      await daemon.processed(second.id);
      const secondEvents = await daemon.store.readEvents(second.id);
      expect(secondEvents.filter((e) => e.kind === "network")).toHaveLength(0);
      await page.close();
    } finally {
      await session.close();
    }
  }, 60_000);

  it("with the active-tab setting, keeps only the tab in front", async () => {
    const session = await startSession();
    try {
      const { daemon, context } = session;
      const front = await context.newPage();
      await front.goto(`${siteUrl}/?tab=front`);
      const back = await context.newPage();
      await back.goto(`${siteUrl}/?tab=back`);
      await front.bringToFront();
      await front.waitForTimeout(300);

      const created = (await (
        await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "activeTab" }) })
      ).json()) as {
        id: string;
        videoPath: string;
        startedAtMs: number;
      };
      await front.waitForTimeout(600);
      await back.evaluate(() => fetch("/api/me?from=back"));
      await front.evaluate(() => fetch("/api/me?from=front"));
      await front.waitForTimeout(400);
      // Switching tabs moves the capture with the user.
      await back.bringToFront();
      await back.waitForTimeout(400);
      await back.evaluate(() => fetch("/api/me?from=back-after-switch"));
      await front.evaluate(() => fetch("/api/me?from=front-after-switch"));
      await back.waitForTimeout(1200);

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
    } finally {
      await session.close();
    }
  }, 60_000);

  it("a store-installed copy (with update_url) never self-reloads on a daemon hash mismatch, and the store zip connects to an isolated daemon", async () => {
    const work = await mkdtemp(join(tmpdir(), "tape-ext-store-"));
    let storeDaemon: Daemon | undefined;
    let zipDaemon: Daemon | undefined;
    let storeCtx: BrowserContext | undefined;
    let zipCtx: BrowserContext | undefined;
    try {
      // 1. A copy simulating a Chrome Web Store install (update_url set) with a stale version.json
      //    must connect once and must not call chrome.runtime.reload().
      const logs: string[] = [];
      storeDaemon = await startDaemon({
        store: new RecordingStore(join(work, "store-home")),
        port: 0,
        process: { transcribe: false },
        extensionHash: "ffffffffffff",
        log: (m) => logs.push(m),
      });

      const storeExt = join(work, "store-ext");
      await cp(DEFAULT_EXTENSION_SRC, storeExt, { recursive: true });
      const manifest = JSON.parse(await readFile(join(storeExt, "manifest.json"), "utf8")) as Record<string, unknown>;
      manifest.update_url = "https://clients2.google.com/service/update2/crx";
      await writeFile(join(storeExt, "manifest.json"), JSON.stringify(manifest, null, 2));
      await writeFile(join(storeExt, "version.json"), JSON.stringify({ hash: "0000000stale" }));
      const swPath = join(storeExt, "sw.js");
      await writeFile(swPath, (await readFile(swPath, "utf8")).replaceAll("47823", String(storeDaemon.port)));

      // Enable Developer mode so a regression that calls chrome.runtime.reload() actually reloads
      // instead of having Chromium silently disable the unpacked extension.
      const profile = join(work, "profile-store");
      {
        const setup = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true });
        const devPage = await setup.newPage();
        await devPage.goto("chrome://extensions");
        await devPage.evaluate(() =>
          (
            globalThis as unknown as { chrome: { developerPrivate: { updateProfileConfiguration(c: object): Promise<void> } } }
          ).chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }),
        );
        await setup.close();
      }

      storeCtx = await chromium.launchPersistentContext(profile, {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${storeExt}`, `--load-extension=${storeExt}`],
      });
      const sw = storeCtx.serviceWorkers()[0] ?? (await storeCtx.waitForEvent("serviceworker"));
      const end = Date.now() + 15_000;
      while (storeDaemon.extensions().length === 0) {
        if (Date.now() > end) throw new Error("store-mode extension never connected");
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 2000));
      const connects = logs.filter((l) => l.includes("extension connected:")).length;
      const reloadedFor = await sw.evaluate(async () => {
        const { reloadedFor: v } = await (
          globalThis as unknown as { chrome: { storage: { local: { get(k: string): Promise<{ reloadedFor?: string }> } } } }
        ).chrome.storage.local.get("reloadedFor");
        return v ?? null;
      });
      expect(connects).toBe(1);
      expect(reloadedFor).toBeNull();
      expect(storeDaemon.extensions()).toHaveLength(1);

      // 2. The packaged Chrome Web Store zip (without `key`) extracts cleanly, gets a distinct ID,
      //    and connects to an isolated daemon when that ID is configured via TAPE_CHROME_WEB_STORE_ID.
      const zipPath = join(work, "tape-capture.zip");
      await packExtension(DEFAULT_EXTENSION_SRC, zipPath);
      const extracted = join(work, "extracted");
      await mkdir(extracted, { recursive: true });
      execFileSync("unzip", ["-q", zipPath, "-d", extracted]);
      const extractedManifest = JSON.parse(await readFile(join(extracted, "manifest.json"), "utf8")) as Record<string, unknown>;
      expect(extractedManifest.key).toBeUndefined();
      expect(existsSync(join(extracted, "version.json"))).toBe(false);

      // Chromium derives an unpacked extension's ID from SHA-256 of its realpath (first 32 hex nibbles mapped 0-f -> a-p).
      const pathHex = createHash("sha256").update(realpathSync(extracted)).digest("hex").slice(0, 32);
      const expectedZipId = [...pathHex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
      expect(expectedZipId).not.toBe(UNPACKED_EXTENSION_ID);

      // startDaemon reads TAPE_CHROME_WEB_STORE_ID synchronously before its first await; keep the env override off the event loop.
      const zipStore = new RecordingStore(join(work, "zip-home"));
      let zipDaemonPromise: Promise<Daemon>;
      process.env.TAPE_CHROME_WEB_STORE_ID = expectedZipId;
      try {
        zipDaemonPromise = startDaemon({
          store: zipStore,
          port: 0,
          process: { transcribe: false },
          log: () => {},
        });
      } finally {
        delete process.env.TAPE_CHROME_WEB_STORE_ID;
      }
      zipDaemon = await zipDaemonPromise;

      // Rewrite port before loading so the extracted worker never contacts the user's :47823 daemon.
      const zipSwFile = join(extracted, "sw.js");
      await writeFile(zipSwFile, (await readFile(zipSwFile, "utf8")).replaceAll("47823", String(zipDaemon.port)));

      zipCtx = await chromium.launchPersistentContext(join(work, "profile-zip"), {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extracted}`, `--load-extension=${extracted}`],
      });
      const zipSw = zipCtx.serviceWorkers()[0] ?? (await zipCtx.waitForEvent("serviceworker"));
      const zipId = new URL(zipSw.url()).host;
      expect(zipId).toBe(expectedZipId);
      const zipEnd = Date.now() + 15_000;
      while (zipDaemon.extensions().length === 0) {
        if (Date.now() > zipEnd) throw new Error("extracted store-zip extension never connected to isolated daemon");
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(zipDaemon.extensions()).toHaveLength(1);
    } finally {
      await zipCtx?.close();
      await zipDaemon?.close();
      await storeCtx?.close();
      await storeDaemon?.close();
      await rm(work, { recursive: true, force: true });
    }
  }, 60_000);

  it("captures a tab whose page was loaded before the extension could hook it", async () => {
    // A copy of the extension without manifest content scripts: the only way into the page is the
    // injection the service worker does when a recording starts. That is the situation of a tab
    // that was open before the extension was installed.
    const work = await mkdtemp(join(tmpdir(), "tape-ext-noscripts-"));
    let daemon: Daemon | undefined;
    let ctx: BrowserContext | undefined;
    try {
      daemon = await startDaemon({
        store: new RecordingStore(join(work, "home")),
        port: 0,
        process: { transcribe: false },
        flushMs: 800,
        log: () => {},
      });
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

      ctx = await chromium.launchPersistentContext(join(work, "profile"), {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
      });
      const page = await ctx.newPage();
      await page.goto(siteUrl);
      expect(await page.evaluate(() => "__tapeHooked" in window)).toBe(false);
      const end = Date.now() + 15_000;
      while (daemon.extensions().length === 0) {
        if (Date.now() > end) throw new Error("extension never connected");
        await new Promise((r) => setTimeout(r, 100));
      }

      const created = (await (
        await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
      ).json()) as {
        id: string;
        videoPath: string;
        startedAtMs: number;
      };
      await page.waitForFunction(() => "__tapeHooked" in window, null, { timeout: 5000 });
      await page.waitForTimeout(300);
      await page.click("#save"); // same document as before: no reload
      await page.waitForTimeout(1500);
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
      await daemon?.close();
      await rm(work, { recursive: true, force: true });
    }
  }, 60_000);

  it("captures network, console, clicks and typing from a real page", async () => {
    const session = await startSession();
    try {
      const { daemon, context } = session;
      const created = (await (
        await fetch(`${daemon.url}/api/recordings`, { method: "POST", body: JSON.stringify({ captureScope: "allTabs" }) })
      ).json()) as {
        id: string;
        videoPath: string;
        startedAtMs: number;
      };
      await new Promise((r) => setTimeout(r, 500));

      const page = await context.newPage();
      await page.goto(siteUrl);
      await page.fill("input[name=email]", "ada@example.com");
      await page.fill("input[name=pw]", "hunter22");
      // Clicking a filled password field must not leak its value via click.text.
      await page.click("input[name=pw]");
      await page.click("#save");
      await page.waitForTimeout(1500);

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
      expect(find("navigation", (e) => e.url.startsWith(siteUrl))).toBeTruthy();

      expect(find("console", (e) => e.level === "error" && e.message.startsWith("Save failed: db timeout"))?.message).toContain(
        '{"code":500}',
      );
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
      expect(res.content[0]!.text).toContain("POST " + siteUrl + "/api/save → 500");
      expect(res.content[0]!.text).toContain('{"error":"db timeout"}');
      await client.close();
    } finally {
      await session.close();
    }
  }, 60_000);

  it("names the browser by the app it runs as, not only by what the extension reports", async () => {
    const session = await startSession();
    try {
      // Playwright's Chromium reports the "Chromium" brand; its app bundle is named otherwise.
      const app = appNameFromPath(chromium.executablePath());
      expect(app).toBeTruthy();
      expect(session.daemon.extensions()[0]!.name).toMatch(new RegExp(`^${app} \\d+$`));
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reconnects within seconds when the daemon restarts", async () => {
    const session = await startSession();
    try {
      const { port, store } = session.daemon;
      await session.daemon.close();
      await new Promise((r) => setTimeout(r, 300));
      session.daemon = await startDaemon({ store, port, process: { transcribe: false }, flushMs: 800, log: () => {} });
      const started = Date.now();
      while (session.daemon.extensions().length === 0) {
        // The extension's alarm alone would take up to 30 s.
        if (Date.now() - started > 5000) throw new Error("extension did not reconnect within 5 s");
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      await session.close();
    }
  }, 30_000);
});
