// Shared test page, isolated daemon, and Chromium extension harness for e2e suites.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";
import { RecordingStore } from "../../src/core/store.ts";
import type { CapturedEvent } from "../../src/core/types.ts";
import { startDaemon, type Daemon } from "../../src/daemon/server.ts";

export const EXTENSION_SRC = join(import.meta.dirname, "..", "..", "..", "extension");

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

export interface TestSite {
  server: Server;
  url: string;
  close(): void;
}

export async function startSite(): Promise<TestSite> {
  const server = createServer((req, res) => {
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
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  return { server, url, close: () => server.close() };
}

export interface Session {
  daemon: Daemon;
  context: BrowserContext;
  /** The extension's service worker. */
  worker: Worker;
  close(): Promise<void>;
}

// The waits below have no budget of their own: a loaded CI runner can outlast any fixed one, and the test's
// timeout ends a wait for something that never happens. They wait on what the product does, never on a guess
// at how long it takes.

const tick = () => new Promise((r) => setTimeout(r, 50));

/** Polls `cond` until it holds. A wait past 10 s says what it waits for, so a test that times out names it. */
export async function until(cond: () => boolean | Promise<boolean>, what: string | (() => string) = "a condition"): Promise<void> {
  const started = Date.now();
  let told = false;
  while (!(await cond())) {
    if (!told && Date.now() - started > 10_000) {
      told = true;
      console.warn(`still waiting for ${typeof what === "string" ? what : what()}`);
    }
    await tick();
  }
}

/** Playwright's own waits (goto, click, waitForEvent…) defer to the test's timeout too. */
export function noPlaywrightTimeouts(context: BrowserContext): void {
  context.setDefaultTimeout(0);
}

/** The extension's service worker in `context`. */
export async function extensionWorker(context: BrowserContext): Promise<Worker> {
  return context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
}

/**
 * Resolves once the daemon has stored, for recording `id`, an event matching each of `wanted`, and has named
 * their sources on the recording. That second write follows a source's first batch, and a stop sent while it
 * runs would race it on meta.json.
 */
export async function stored(daemon: Daemon, id: string, ...wanted: Array<(e: CapturedEvent) => boolean>): Promise<void> {
  let missing = "";
  await until(
    async () => {
      // Stream records carry an SSE stream's or WebSocket's messages; `wanted` matches the events themselves.
      const events = (await daemon.store.readRawEvents(id)).filter((e): e is CapturedEvent => e.kind !== "stream");
      const found = wanted.map((w) => events.find(w));
      missing = `events ${found.flatMap((e, i) => (e ? [] : [String(i)])).join(", ")} of ${events.length}`;
      if (found.some((e) => !e)) return false;
      const named = new Set((await daemon.store.readMeta(id)).sources?.map((s) => s.id));
      missing = `sources (has ${[...named].join(", ")})`;
      return found.every((e) => !e!.sourceId || named.has(e!.sourceId));
    },
    () => `recording ${id} to store what the test checks (missing ${missing})`,
  );
}

/** Evaluates `expression` in the service worker's global scope, where sw.js keeps its state (`recording`, `ws`…). */
export function inWorker<T>(worker: Worker, expression: string): Promise<T> {
  return worker.evaluate<T>(expression);
}

/**
 * Resolves once recording `id` captures in `page`. First the service worker must have finished starting it
 * (`watch` must hook it before the start): starting re-injects relay.js into open tabs, and until the new copy
 * reads the recording from storage, what the page reports goes nowhere. Then the page hook must be on: the
 * relay answers a `__tape_hello` with the hook's state as `__tape_ctl`, which the page's own world can see.
 */
export async function armed(worker: Worker, page: Page, id: string): Promise<void> {
  await until(async () => (await seen(worker)).some((c) => c.via === "started" && c.id === id), `the worker to start ${id}`);
  await until(
    () =>
      page.evaluate(() => {
        const w = window as unknown as { __tapeArmed?: boolean };
        if (w.__tapeArmed === undefined) {
          w.__tapeArmed = false;
          window.addEventListener("__tape_ctl", (e) => (w.__tapeArmed = JSON.parse((e as CustomEvent<string>).detail).enabled));
        }
        window.dispatchEvent(new CustomEvent("__tape_hello"));
        return w.__tapeArmed;
      }),
    `the page hook in ${page.url()} to capture ${id}`,
  );
}

/** What the service worker's `push`, `fromWebRequest` and `setRecording` did, once `watch` hooked them. */
export interface Seen {
  via: "push" | "webRequest" | "started";
  /** The recording a finished `setRecording` call started or kept. */
  id?: string;
  kind?: string;
  url?: string;
  tabId?: number;
}

/**
 * Wraps sw.js's `push` (every event the worker keeps or drops by scope), `fromWebRequest` (every finished
 * request, recording or not) and `setRecording` (a start, once its injection into open tabs is done) to record
 * their calls, so a test can wait on what the worker did. All three are top-level function declarations, which
 * their callers look up by name on each call. Hook a worker before the recordings a test waits on start.
 */
export async function watch(worker: Worker): Promise<void> {
  await worker.evaluate(() => {
    const g = globalThis as unknown as {
      __tapeSeen?: Seen[];
      push: (e: { kind?: string; url?: string; tabId?: number }) => void;
      fromWebRequest: (d: { url?: string; tabId?: number }, extra: unknown) => void;
      setRecording: (r: { id: string } | null) => Promise<void>;
    };
    if (g.__tapeSeen) return;
    const seen: Seen[] = (g.__tapeSeen = []);
    const push = g.push;
    const fromWebRequest = g.fromWebRequest;
    const setRecording = g.setRecording;
    g.push = (e) => {
      seen.push({ via: "push", kind: e.kind, url: e.url, tabId: e.tabId });
      push(e);
    };
    g.fromWebRequest = (d, extra) => {
      seen.push({ via: "webRequest", url: d.url, tabId: d.tabId });
      fromWebRequest(d, extra);
    };
    g.setRecording = async (r) => {
      await setRecording(r);
      if (r) seen.push({ via: "started", id: r.id });
    };
  });
}

/** What `watch` recorded so far. */
export function seen(worker: Worker): Promise<Seen[]> {
  return worker.evaluate(() => (globalThis as unknown as { __tapeSeen: Seen[] }).__tapeSeen);
}

/** Starts an isolated daemon and a Chromium context with the unpacked extension pointed at it. */
export async function startSession(): Promise<Session> {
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
    noPlaywrightTimeouts(context);
    const worker = await extensionWorker(context);
    const connected = daemon;
    await until(() => connected.extensions().length > 0, "the extension to connect");
    await watch(worker);
    const session: Session = {
      daemon,
      context,
      worker,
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
