// Shared test page, isolated daemon, and Chromium extension harness for e2e suites.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { RecordingStore } from "../../src/core/store.ts";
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
  close(): Promise<void>;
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
