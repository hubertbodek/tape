// End-to-end journey against an isolated daemon started by launch.sh:
// a browser tab with the real extension → recording started and stopped through the same HTTP
// calls Tape.app makes → processing (ffprobe, poster, whisper) → an agent reads it over stdio MCP
// → the viewer renders it. Every check is written to <evidence>/summary.json.
//
//   node .agents/skills/verify-tape/scripts/journey.ts <run-dir> [--no-speech] [--headed]
//
// What it stands in for: Tape.app's ScreenCaptureKit + microphone capture. The video is generated
// with ffmpeg (test pattern) and macOS `say` (voiceover) and written to the videoPath the daemon
// hands out, exactly where the app writes its file. Everything after that is the real code path.
//
// Against a release app's daemon (launch.sh with TAPE_VERIFY_APP) the extension and the MCP server
// come from the app's Contents/Resources too, and extra checks cover the bundle itself. The daemon
// and the MCP server then run in a sandbox that hides Homebrew, so poster, frames and transcript
// come from the app's own ffmpeg, ffprobe and whisper-cli.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cp, copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import { extensionHash } from "../../../../apps/daemon/src/core/checkout.ts";
import { EXTENSION_IDS } from "../../../../apps/daemon/src/daemon/server.ts";
import { DEFAULT_EXTENSION_SRC, packExtension } from "../../../../scripts/pack-extension.mts";

const args = process.argv.slice(2);
const runDir = args.find((a) => !a.startsWith("--"));
if (!runDir) {
  console.error("usage: node journey.ts <run-dir> [--no-speech] [--headed]");
  process.exit(2);
}
const speech = !args.includes("--no-speech");
const headed = args.includes("--headed");

const env = Object.fromEntries(
  (await readFile(join(runDir, "run.env"), "utf8"))
    .split("\n")
    .map((l) => l.match(/^([A-Z_]+)='(.*)'$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => [m[1]!, m[2]!]),
) as Record<string, string>;
const PORT = Number(env.TAPE_PORT);
if (!PORT || PORT === 47823) throw new Error("run.env has no isolated TAPE_PORT");
const BASE = `http://127.0.0.1:${PORT}`;
const REPO = env.TAPE_VERIFY_REPO!;
/** Contents/Resources of the release app under test; empty when the daemon runs from the checkout. */
const RES = env.TAPE_VERIFY_APP ? join(env.TAPE_VERIFY_APP, "Contents", "Resources") : "";
const HELPERS = env.TAPE_VERIFY_APP ? join(env.TAPE_VERIFY_APP, "Contents", "Helpers") : "";
/** sandbox-exec profile hiding /opt/homebrew and /usr/local (release runs only). */
const SANDBOX = env.TAPE_VERIFY_SANDBOX ?? "";
const EVIDENCE = join(runDir, "evidence");
const FFMPEG = existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
const SPOKEN = "The save button failed. The server returned an error about a database timeout.";
// An English voice for English text. The system default follows the Mac's locale (e.g. Zosia on a
// Polish Mac), and whisper's auto-detect then picks the wrong language. TAPE_VERIFY_VOICE overrides.
const VOICE = process.env.TAPE_VERIFY_VOICE ?? "Samantha";

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({
    name,
    ok,
    detail: detail === undefined ? undefined : String(detail).slice(0, 400),
  });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  — ${String(detail).slice(0, 200)}`}`);
}
/** The MCP launcher agents register, and the `exec` line it runs now. */
const LAUNCHER = join(env.TAPE_HOME!, "bin", "tape-mcp");
const launcherRuns = async () => (await readFile(LAUNCHER, "utf8").catch(() => "")).match(/^exec (.*)$/m)?.[1] ?? "";
/** The daemon writes the launcher right after it listens; give it a moment to show `want`. */
async function launcherRunsSoon(want: string) {
  for (let end = Date.now() + 3000; (await launcherRuns()) !== want && Date.now() < end; await sleep(100));
  return launcherRuns();
}
// Node reports its own path resolved ($TMPDIR is under the /var → /private/var link).
const bundledMcp = (res: string) => `'${join(realpathSync(res), "..", "Helpers", "node")}' '${realpathSync(res)}/daemon/mcp.mjs' "$@"`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Status of a raw request to the daemon with exactly these headers; 101 when a WebSocket upgrade went through. */
function rawStatus(path: string, headers: Record<string, string>): Promise<number> {
  const ws = {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  };
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port: PORT,
      path,
      headers: { ...(path === "/ext" ? ws : {}), ...headers },
    });
    req.on("upgrade", (res, socket) => (socket.destroy(), resolve(res.statusCode!)));
    req.on("response", (res) => (res.resume(), resolve(res.statusCode!)));
    req.on("error", reject);
    req.end();
  });
}
async function api<T>(path: string, init?: RequestInit, base = BASE): Promise<T> {
  const res = await fetch(base + path, init);
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} → ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

for (const d of ["recording", "mcp", "frames", "ui"]) await mkdir(join(EVIDENCE, d), { recursive: true });
await mkdir(join(runDir, "media"), { recursive: true });

// 1. A page that fails the way a user would report: a POST that returns 500, a console error, an
//    uncaught exception, a 404 image, and a password field that must be masked.
const PAGE = `<!doctype html><html><head><title>Settings</title></head><body>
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
const site = createServer((req, res) => {
  if (req.url === "/api/save")
    return res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "db timeout" }));
  if (req.url === "/api/me") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: 7, name: "Ada" }));
  if (req.url === "/missing.png") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
});
await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
const siteAddr = site.address();
const SITE = `http://127.0.0.1:${typeof siteAddr === "object" && siteAddr ? siteAddr.port : 0}`;

// 2. The real extension, unchanged except for the daemon port (it hard-codes 47823).
const ext = join(runDir, "extension");
await cp(RES ? join(RES, "extension") : join(REPO, "apps", "extension"), ext, {
  recursive: true,
});
for (const f of ["sw.js", "popup.js"]) {
  const p = join(ext, f);
  await writeFile(p, (await readFile(p, "utf8")).replaceAll("47823", String(PORT)));
}
// `npm run tape:use` stamps the copy a browser loads. A stamp other than the daemon's stands for a
// browser still running the extension of the previously used worktree.
await writeFile(join(ext, "version.json"), JSON.stringify({ hash: "0000000stale" }));
// Developer mode on, as in any browser where someone used Load unpacked. Without it Chromium
// disables an unpacked extension that reloads itself.
{
  const setup = await chromium.launchPersistentContext(join(runDir, "chromium-profile"), { channel: "chromium", headless: true });
  const devPage = await setup.newPage();
  await devPage.goto("chrome://extensions");
  await devPage.evaluate(() =>
    (
      globalThis as unknown as {
        chrome: {
          developerPrivate: {
            updateProfileConfiguration(c: object): Promise<void>;
          };
        };
      }
    ).chrome.developerPrivate.updateProfileConfiguration({
      inDeveloperMode: true,
    }),
  );
  await setup.close();
}
const context = await chromium.launchPersistentContext(join(runDir, "chromium-profile"), {
  channel: "chromium",
  headless: !headed,
  // rebound.test resolves to 127.0.0.1, as a DNS-rebinding attacker's own hostname would.
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--host-resolver-rules=MAP rebound.test 127.0.0.1"],
});
let exitCode = 0;
let fresh: ChildProcess | undefined;
let watchBrowser: import("playwright").Browser | undefined;
let storeDaemonProc: ChildProcess | undefined;
let retentionProc: ChildProcess | undefined;
let models: ReturnType<typeof createServer> | undefined;
try {
  if (RES) {
    // The release app: its own Node and daemon bundle, no checkout, and the extension the browser
    // loads replaced by the bundle's (launch.sh left an older app's copy there).
    const health = await api<{ checkout?: unknown; extension?: string }>("/api/health");
    const cmd = execFileSync("ps", ["-o", "command=", "-p", env.TAPE_DAEMON_PID!], { encoding: "utf8" }).trim();
    check(
      "the daemon is the release app's bundled Node running daemon/main.mjs, and /api/health reports no checkout",
      cmd === `${HELPERS}/node ${RES}/daemon/main.mjs` && health.checkout === undefined,
      JSON.stringify({ cmd, checkout: health.checkout }),
    );
    const jit = spawnSync(
      "/usr/bin/sandbox-exec",
      [
        "-f",
        SANDBOX,
        join(HELPERS, "node"),
        "--allow-natives-syntax",
        "--no-concurrent-recompilation",
        "--trace-opt",
        "-e",
        "function tapeJit(x) { return x * 2 + 1; } %PrepareFunctionForOptimization(tapeJit); tapeJit(1); %OptimizeFunctionOnNextCall(tapeJit); if (tapeJit(2) !== 5) process.exit(1);",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    await writeFile(join(EVIDENCE, "node-jit.log"), `${jit.stdout ?? ""}${jit.stderr ?? ""}\nexit=${jit.status} signal=${jit.signal}\n`);
    check(
      "the bundled Node JIT compiles and runs a function in the release sandbox",
      jit.status === 0 && /completed compil\w+ .*<JSFunction tapeJit /.test(jit.stdout),
      `exit=${jit.status} signal=${jit.signal} (node-jit.log)`,
    );
    const synced = join(env.TAPE_HOME!, "extension");
    // The daemon copies it before it listens, so it is complete by the ready signal.
    const stamp = JSON.parse(await readFile(join(synced, "version.json"), "utf8")) as { hash?: string };
    const bundled = extensionHash(join(RES, "extension"));
    check(
      "the bundled daemon replaced the older extension copy: stamp = /api/health extension = bundle's hash, old files gone",
      stamp.hash === bundled && health.extension === bundled && extensionHash(synced) === bundled && !existsSync(join(synced, "old.js")),
      JSON.stringify({
        stamp: stamp.hash,
        health: health.extension,
        bundled,
        copy: extensionHash(synced),
      }),
    );
    const { server } = await api<{
      server: { command: string; args: string[] };
    }>("/api/agents");
    check(
      "Connect agent registers /bin/sh <TAPE_HOME>/bin/tape-mcp, a launcher that execs the bundled Node with daemon/mcp.mjs",
      server.command === "/bin/sh" &&
        JSON.stringify(server.args) === JSON.stringify([LAUNCHER]) &&
        (await launcherRunsSoon(bundledMcp(RES))) === bundledMcp(RES),
      JSON.stringify({ server, launcher: await launcherRuns() }),
    );
    const notices = join(RES, "licenses", "THIRD_PARTY_NOTICES.md");
    check(
      "the app ships THIRD_PARTY_NOTICES.md and Tape's LICENSE in Resources/licenses, the same as the checkout's",
      existsSync(notices) &&
        readFileSync(notices, "utf8") === readFileSync(join(REPO, "THIRD_PARTY_NOTICES.md"), "utf8") &&
        existsSync(join(RES, "licenses", "Tape-LICENSE")),
    );
    const tools = ["ffmpeg", "ffprobe", "whisper-cli"].map((t) => {
      const path = join(HELPERS, t);
      if (!existsSync(path)) return { t, missing: true };
      const libs = execFileSync("otool", ["-L", path], { encoding: "utf8" })
        .split("\n")
        .slice(1)
        .map((l) => l.trim().split(" ")[0]!)
        .filter(Boolean);
      return {
        t,
        foreign: libs.filter((l) => !l.startsWith("/usr/lib/") && !l.startsWith("/System/Library/")),
      };
    });
    check(
      "the app ships ffmpeg, ffprobe and whisper-cli in Contents/Helpers, linked only against system libraries",
      tools.every((x) => !x.missing && x.foreign?.length === 0),
      JSON.stringify(tools),
    );
    // The same profile launch.sh started the daemon with: it must run programs (a broken profile
    // fails both probes) and must not see Homebrew's ffmpeg.
    const brew = "/opt/homebrew/bin/ffmpeg";
    const sees = (path: string) => {
      try {
        execFileSync("/usr/bin/sandbox-exec", ["-f", SANDBOX, "/bin/test", "-e", path]);
        return true;
      } catch {
        return false;
      }
    };
    const runs = !!SANDBOX && sees("/bin/sh");
    check(
      "the release daemon's sandbox runs programs but hides Homebrew (cannot see /opt/homebrew/bin/ffmpeg)",
      runs && !sees(brew),
      `${SANDBOX || "no sandbox in run.env"}; runs programs: ${runs}; outside it ${brew} ${existsSync(brew) ? "exists" : "is absent too"}`,
    );
  }

  if (!context.serviceWorkers().length) await context.waitForEvent("serviceworker");
  let health = await api<{ extensions: { name: string }[] }>("/api/health");
  for (let end = Date.now() + 15_000; health.extensions.length === 0 && Date.now() < end; await sleep(200))
    health = await api("/api/health");
  check("extension connects to the isolated daemon (GET /api/health lists it)", health.extensions.length > 0, JSON.stringify(health));
  // Playwright's Chromium reports the "Chromium" brand; the daemon names it by its app bundle.
  const appName = chromium.executablePath().match(/\/([^/]+)\.app\//)?.[1];
  check(
    "browser named by its app, not only by the brand it reports",
    !!appName && new RegExp(`^${appName} \\d+$`).test(health.extensions[0]?.name ?? ""),
    JSON.stringify({ appName, extensions: health.extensions }),
  );

  // After an update the release app replaces a bundled daemon of another version (Daemon.outdated).
  const daemonVersion = JSON.parse(await readFile(join(REPO, "apps/daemon/package.json"), "utf8")).version;
  const reported = await api<{ version?: string }>("/api/health");
  check(`/api/health reports Tape's version ${daemonVersion}`, reported.version === daemonVersion, JSON.stringify(reported));

  // The stale stamp makes the extension reload itself once on the daemon's hello, then reconnect;
  // the stamp on disk stays stale, so it must not reload again.
  const connects = async () => ((await readFile(join(runDir, "daemon.log"), "utf8")).match(/extension connected/g) ?? []).length;
  for (let end = Date.now() + 15_000; (await connects()) < 2 && Date.now() < end; await sleep(200));
  await sleep(3000);
  const reconnects = await connects();
  health = await api("/api/health");
  check(
    "extension stamped with another version reloads itself once, then stays connected",
    reconnects === 2 && health.extensions.length > 0,
    `${reconnects} connects in daemon.log, ${health.extensions.length} connected now`,
  );

  // A Chrome Web Store copy (manifest has update_url) must never self-reload against the daemon's
  // bundled hash, even if a stale version.json is present; and the packaged store zip strips `key`.
  const storeExt = join(runDir, "extension-store");
  await cp(RES ? join(RES, "extension") : join(REPO, "apps", "extension"), storeExt, { recursive: true });
  for (const f of ["sw.js", "popup.js"]) {
    const p = join(storeExt, f);
    await writeFile(p, (await readFile(p, "utf8")).replaceAll("47823", String(PORT)));
  }
  const storeManifest = JSON.parse(await readFile(join(storeExt, "manifest.json"), "utf8")) as Record<string, unknown>;
  storeManifest.update_url = "https://clients2.google.com/service/update2/crx";
  await writeFile(join(storeExt, "manifest.json"), JSON.stringify(storeManifest, null, 2));
  await writeFile(join(storeExt, "version.json"), JSON.stringify({ hash: "0000000stale" }));
  const storeProfile = join(runDir, "chromium-profile-store");
  {
    const setupStore = await chromium.launchPersistentContext(storeProfile, {
      channel: "chromium",
      headless: true,
    });
    const devPage = await setupStore.newPage();
    await devPage.goto("chrome://extensions");
    await devPage.evaluate(() =>
      (
        globalThis as unknown as {
          chrome: {
            developerPrivate: {
              updateProfileConfiguration(c: object): Promise<void>;
            };
          };
        }
      ).chrome.developerPrivate.updateProfileConfiguration({
        inDeveloperMode: true,
      }),
    );
    await setupStore.close();
  }
  const connectsBeforeStore = await connects();
  const storeCtx = await chromium.launchPersistentContext(storeProfile, {
    channel: "chromium",
    headless: !headed,
    args: [`--disable-extensions-except=${storeExt}`, `--load-extension=${storeExt}`],
  });
  try {
    const storeSw = storeCtx.serviceWorkers()[0] ?? (await storeCtx.waitForEvent("serviceworker"));
    for (let end = Date.now() + 15_000; (await connects()) <= connectsBeforeStore && Date.now() < end; await sleep(200));
    await sleep(2500);
    const storeDelta = (await connects()) - connectsBeforeStore;
    const sameWorker = storeCtx.serviceWorkers()[0] === storeSw;
    const storeReloadedFor = await storeSw.evaluate(async () => {
      const { reloadedFor } = await (
        globalThis as unknown as {
          chrome: {
            storage: {
              local: { get(k: string): Promise<{ reloadedFor?: string }> };
            };
          };
        }
      ).chrome.storage.local.get("reloadedFor");
      return reloadedFor ?? null;
    });
    check(
      "store-installed extension (with update_url) connects once and never self-reloads on hash mismatch",
      sameWorker && storeDelta === 1 && storeReloadedFor === null,
      JSON.stringify({ sameWorker, storeDelta, storeReloadedFor }),
    );
  } finally {
    await storeCtx.close();
  }

  const packed = await packExtension(RES ? join(RES, "extension") : DEFAULT_EXTENSION_SRC, join(runDir, "tape-capture-store.zip"));
  const packedManifest = JSON.parse(
    execFileSync("unzip", ["-p", packed.outPath, "manifest.json"], {
      encoding: "utf8",
    }),
  ) as Record<string, unknown>;
  check(
    "packExtension writes a valid Chrome Web Store zip without key or version.json",
    packedManifest.manifest_version === 3 &&
      !("key" in packedManifest) &&
      !packed.files.includes("version.json") &&
      !packed.files.includes("package.json"),
    JSON.stringify({ sha256: packed.sha256, files: packed.files.length }),
  );

  // DNS rebinding and foreign extensions: the daemon serves only its own host names and only Tape's extension.
  const extId = new URL(context.serviceWorkers()[0]!.url()).host;
  check("the loaded extension has the pinned ID (manifest key)", extId === EXTENSION_IDS[0], extId);
  const probe = await context.newPage();
  const rebound = await probe.goto(`http://rebound.test:${PORT}/api/recordings`);
  check("a page on a rebound hostname gets 403 from GET /api/recordings", rebound?.status() === 403, rebound?.status());
  const own = await probe.goto(`http://localhost:${PORT}/api/recordings`);
  check("the same request on localhost still gets 200", own?.status() === 200, own?.status());
  await probe.close();
  const hosts = {
    evilApi: await rawStatus("/api/recordings", {
      host: `evil.example:${PORT}`,
    }),
    evilExt: await rawStatus("/ext", {
      host: `evil.example:${PORT}`,
      origin: `chrome-extension://${extId}`,
    }),
    otherExt: await rawStatus("/ext", {
      host: `127.0.0.1:${PORT}`,
      origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
    }),
    ownExt: await rawStatus("/ext", {
      host: `localhost:${PORT}`,
      origin: `chrome-extension://${extId}`,
    }),
  };
  check(
    "Host evil.example gets 403 on /api/recordings and /ext; another extension's /ext upgrade gets 403; ours gets 101",
    hosts.evilApi === 403 && hosts.evilExt === 403 && hosts.otherExt === 403 && hosts.ownExt === 101,
    JSON.stringify(hosts),
  );

  // 3. The user has the page open, then starts recording (Daemon.swift create(activeTabOnly: true)).
  //    A second tab is open too; the user switches to it and back during the recording.
  const other = await context.newPage();
  await other.goto(`${SITE}/?tab=other`);
  const page = await context.newPage();
  await page.goto(SITE);
  await page.bringToFront();
  // Someone has the library open the whole time, in a browser of its own so the extension's active tab stays
  // the test page. Recording, processing and ready must reach it through the one stream, without a reload.
  watchBrowser = await chromium.launch({ channel: "chromium", headless: true });
  const watch = await watchBrowser.newPage();
  let watchLoads = 0;
  let watchStreams = 0;
  watch.on("framenavigated", (f) => {
    if (f === watch.mainFrame()) watchLoads++;
  });
  watch.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/stream") watchStreams++;
  });
  await watch.goto(`http://localhost:${PORT}/`);
  await watch.getByRole("heading", { name: "Recordings" }).waitFor({ timeout: 10_000 });
  await sleep(300);
  const created = await api<{
    id: string;
    number: number;
    videoPath: string;
    startedAtMs: number;
    ref: string;
    link: string;
  }>("/api/recordings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ captureScope: "activeTab" }),
  });
  console.log(`recording #${created.number} (${created.id})  ${created.ref}`);
  check(
    "POST /api/recordings returns a videoPath inside the isolated TAPE_HOME",
    created.videoPath.startsWith(env.TAPE_HOME!),
    created.videoPath,
  );
  check(
    "POST /api/recordings assigns tape number #1 and tape://1 ref",
    created.number === 1 && created.ref === "tape://1",
    JSON.stringify({ number: created.number, ref: created.ref }),
  );
  const watchCard = watch.locator("[data-slot=card]").filter({ has: watch.locator(`a[href="/r/${created.id}"]`) });
  const liveRecording = await watchCard
    .locator("[data-slot=badge][data-variant=record]")
    .waitFor({ timeout: 5000 })
    .then(
      () => true,
      () => false,
    );
  check(
    "open library shows a started recording as 'recording' without a reload",
    liveRecording,
    await watchCard.textContent().catch(() => null),
  );
  await sleep(600);

  // 4. What the user does on screen: reload to reproduce (document, navigation and the 404 image
  //    now fall inside the recording), then fill the form and press Save.
  await page.reload();
  await page.fill("input[name=email]", "ada@example.com");
  await page.fill("input[name=pw]", "hunter22");
  await page.click("#save");
  await page.waitForTimeout(1500);
  await other.bringToFront();
  await other.waitForTimeout(500);
  await page.bringToFront();
  await page.waitForTimeout(500);
  await page.screenshot({
    path: join(EVIDENCE, "ui", "test-page-during-recording.png"),
  });

  // 5. Stand-in for ScreenCaptureKit + mic: a video covering the whole window, with a voiceover.
  const elapsedMs = Date.now() - created.startedAtMs;
  // At least 30 s, so the viewer's 5 s and 10 s seek checks land away from both ends.
  const durationS = Math.max(30, Math.ceil(elapsedMs / 1000) + 1);
  const media = join(runDir, "media");
  const ff = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=1280x720:rate=30:duration=${durationS}`];
  if (speech) {
    execFileSync("say", ["-v", VOICE, "-o", join(media, "speech.aiff"), SPOKEN]);
    ff.push(
      "-i",
      join(media, "speech.aiff"),
      "-filter_complex",
      "[1:a]adelay=500|500,apad[a]",
      "-map",
      "0:v",
      "-map",
      "[a]",
      "-c:a",
      "aac",
      "-shortest",
    );
  }
  ff.push("-c:v", "libx264", "-pix_fmt", "yuv420p", join(media, "video.mp4"));
  execFileSync(FFMPEG, ff);
  await copyFile(join(media, "video.mp4"), created.videoPath);

  // 6. Stop, like Daemon.swift stop(id:result:).
  await api(`/api/recordings/${created.id}/stop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      startedAtMs: created.startedAtMs,
      endedAtMs: created.startedAtMs + durationS * 1000,
      width: 1280,
      height: 720,
      hasAudio: speech,
    }),
  });
  // An update's relaunch waits for this count (UpdateGate): the stopped recording counts at once.
  const processingAfterStop = (await api<{ processing?: number }>("/api/health")).processing;
  check("/api/health counts the stopped recording in processing", processingAfterStop === 1, processingAfterStop);

  // 7. Processing (whisper can take a while on the first model load).
  let meta: Record<string, any> = {};
  for (let end = Date.now() + 5 * 60_000; Date.now() < end; await sleep(1000)) {
    meta = await api(`/api/recordings/${created.id}`);
    if (meta.status === "ready" || meta.status === "failed") break;
  }
  check("recording reaches status 'ready'", meta.status === "ready", JSON.stringify({ status: meta.status, error: meta.error }));
  check(
    "meta.title is generated automatically",
    typeof meta.title === "string" && meta.title.trim().length > 0,
    JSON.stringify(meta.title),
  );
  // Ready: no status badge left, the poster and the duration in its place.
  const liveReady = await watch
    .waitForFunction(
      (id) => {
        const card = document.querySelector(`a[href="/r/${id}"]`)?.closest("[data-slot=card]");
        return (
          !!card &&
          !card.querySelector("[data-variant=record],[data-variant=warning]") &&
          !!card.querySelector("img") &&
          /\d+:\d\d/.test(card.textContent ?? "")
        );
      },
      created.id,
      { timeout: 10_000 },
    )
    .then(
      () => true,
      () => false,
    );
  check(
    "open library shows the processed recording (poster, duration, no status badge) without a reload",
    liveReady && watchLoads === 1,
    JSON.stringify({
      loads: watchLoads,
      card: await watchCard.textContent().catch(() => null),
    }),
  );
  // The generated title reaches the open library too, before the viewer renames the recording below.
  const watchLink = watch.locator(`a[href="/r/${created.id}"]`);
  await watch
    .waitForFunction(
      ([id, t]) => document.querySelector(`a[href="/r/${id}"]`)?.textContent?.trim() === t,
      [created.id, meta.title] as const,
      {
        timeout: 5000,
      },
    )
    .catch(() => {});
  const cardTitle = ((await watchLink.textContent().catch(() => "")) ?? "").trim();
  check(
    "library card shows the generated title instead of 'Untitled recording'",
    typeof meta.title === "string" && cardTitle === meta.title && cardTitle !== "Untitled recording",
    JSON.stringify({ cardTitle, metaTitle: meta.title }),
  );
  check("open library kept one /api/stream through record, stop and processing", watchStreams === 1, `${watchStreams} stream requests`);
  await watch.screenshot({
    path: join(EVIDENCE, "ui", "library-live-ready.png"),
  });
  await watchBrowser.close();
  let processingAfterReady = (await api<{ processing?: number }>("/api/health")).processing;
  for (let end = Date.now() + 5000; processingAfterReady !== 0 && Date.now() < end; await sleep(200))
    processingAfterReady = (await api<{ processing?: number }>("/api/health")).processing;
  check("/api/health processing is back to 0 once the recording is ready", processingAfterReady === 0, processingAfterReady);
  check("meta.captureScope is activeTab", meta.captureScope === "activeTab", meta.captureScope);
  check("meta.sources names the browser", Array.isArray(meta.sources) && meta.sources.length > 0, JSON.stringify(meta.sources));
  if (speech)
    check(
      "transcript done, language en",
      meta.transcript?.status === "done" && meta.transcript?.language === "en",
      JSON.stringify(meta.transcript),
    );

  // Side effects on disk, copied into evidence.
  const dir = join(env.TAPE_HOME!, "recordings", created.id);
  if (RES && speech) {
    // The daemon's transcript can succeed on CPU. Exercise the same signed whisper-cli with the
    // fixture audio and check that whisper actually selected its Metal backend.
    const wav = join(media, "metal-probe.wav");
    const prefix = join(media, "metal-probe");
    execFileSync("/usr/bin/sandbox-exec", [
      "-f",
      SANDBOX,
      join(HELPERS, "ffmpeg"),
      "-v",
      "error",
      "-y",
      "-i",
      created.videoPath,
      "-vn",
      "-ar",
      "16000",
      "-ac",
      "1",
      wav,
    ]);
    const metal = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-f", SANDBOX, join(HELPERS, "whisper-cli"), "-m", env.TAPE_WHISPER_MODEL!, "-f", wav, "-l", "en", "-oj", "-of", prefix],
      { encoding: "utf8", timeout: 120_000 },
    );
    await writeFile(
      join(EVIDENCE, "whisper-metal.log"),
      `${metal.stdout ?? ""}${metal.stderr ?? ""}\nexit=${metal.status} signal=${metal.signal}\n`,
    );
    check(
      "the bundled whisper-cli transcribes with the Metal backend in the release sandbox",
      metal.status === 0 && /whisper_backend_init_gpu: using MTL\d+ backend/.test(metal.stderr) && existsSync(`${prefix}.json`),
      `exit=${metal.status} signal=${metal.signal} (whisper-metal.log)`,
    );
  }
  for (const f of ["meta.json", "events.jsonl", "poster.jpg", "transcript.json", "transcript.vtt"]) {
    if (existsSync(join(dir, f))) await copyFile(join(dir, f), join(EVIDENCE, "recording", f));
  }
  check("poster.jpg written", existsSync(join(dir, "poster.jpg")));

  // 8. What the extension delivered (HTTP read of the stored, indexed events).
  const events = await api<Array<Record<string, any>>>(`/api/recordings/${created.id}/events`);
  const save = events.filter((e) => e.kind === "network" && String(e.url).endsWith("/api/save"));
  check(
    "POST /api/save captured once with status 500",
    save.length === 1 && save[0]!.status === 500 && save[0]!.method === "POST",
    JSON.stringify(save),
  );
  check(
    "request + response bodies captured",
    save[0]?.requestBody === '{"theme":"dark"}' && save[0]?.responseBody === '{"error":"db timeout"}',
    JSON.stringify(save[0]),
  );
  check("authorization header redacted", save[0]?.requestHeaders?.authorization === "[redacted]", JSON.stringify(save[0]?.requestHeaders));
  check(
    "XHR /api/me captured with body",
    events.some(
      (e) =>
        e.kind === "network" && String(e.url).endsWith("/api/me") && e.resourceType === "xhr" && e.responseBody === '{"id":7,"name":"Ada"}',
    ),
  );
  check(
    "navigation to the test page captured",
    events.some((e) => e.kind === "navigation" && String(e.url).startsWith(SITE)),
  );
  check(
    "document request captured (chrome.webRequest)",
    events.some((e) => e.kind === "network" && e.resourceType === "document" && e.status === 200),
  );
  check(
    "404 image captured",
    events.some((e) => e.kind === "network" && String(e.url).endsWith("/missing.png") && e.status === 404),
  );
  check(
    "console.error captured",
    events.some((e) => e.kind === "console" && e.level === "error" && String(e.message).startsWith("Save failed: db timeout")),
  );
  check(
    "uncaught exception captured",
    events.some((e) => e.kind === "console" && e.origin === "exception" && String(e.message).includes("Boom after save")),
  );
  const click = events.find((e) => e.kind === "click" && e.text === "Save changes");
  check("click captured with selector", click?.selector === 'button[data-testid="save-button"]', JSON.stringify(click));
  check(
    "typed email captured",
    events.some((e) => e.kind === "input" && String(e.selector).includes("email") && e.value === "ada@example.com"),
  );
  const pw = events.find((e) => e.kind === "input" && String(e.selector).includes("pw"));
  check("password masked", !!pw && pw.value !== "hunter22" && /^•+$/.test(pw.value), JSON.stringify(pw));
  const tabs = events.filter((e) => e.kind === "tab").map((e) => ({ url: e.url, initial: !!e.initial }));
  check(
    "tab events: started on the test page, switched to the other tab and back",
    JSON.stringify(tabs) ===
      JSON.stringify([
        { url: `${SITE}/`, initial: true },
        { url: `${SITE}/?tab=other`, initial: false },
        { url: `${SITE}/`, initial: false },
      ]),
    JSON.stringify(tabs),
  );
  check("no secret leaked into events.jsonl", !(await readFile(join(dir, "events.jsonl"), "utf8")).match(/secret-token|hunter22/));

  // 9. An agent reads it over stdio MCP, isolated to this run's library. Against a release app it
  //    runs the command the daemon registers with agents, with no checkout on PATH and Homebrew
  //    hidden (an agent's PATH is its own, so get_frames must find the app's ffmpeg by itself).
  const mcp = new Client({ name: "verify-tape", version: "1" });
  const tapeEnv = {
    TAPE_HOME: env.TAPE_HOME!,
    TAPE_PORT: String(PORT),
    TAPE_URL: `http://localhost:${PORT}`,
  };
  const registered = RES ? (await api<{ server: { command: string; args: string[] } }>("/api/agents")).server : undefined;
  await mcp.connect(
    new StdioClientTransport(
      registered
        ? {
            command: "/usr/bin/sandbox-exec",
            args: ["-f", SANDBOX, registered.command, ...registered.args],
            env: { ...tapeEnv, PATH: "/usr/bin:/bin" },
          }
        : {
            command: process.execPath,
            args: [join(REPO, "apps", "daemon", "src", "mcp", "main.ts")],
            env: tapeEnv,
          },
    ),
  );
  // The server's version comes from apps/daemon/package.json (scripts/version.mts keeps it Tape's).
  const tapeVersion = JSON.parse(await readFile(join(REPO, "package.json"), "utf8")).version;
  check(
    `MCP server reports Tape's version ${tapeVersion}`,
    mcp.getServerVersion()?.version === tapeVersion,
    JSON.stringify(mcp.getServerVersion()),
  );
  const call = async (name: string, a: Record<string, unknown>) => {
    const res = (await mcp.callTool({ name, arguments: a })) as {
      content: Array<{ type: string; text?: string; data?: string }>;
      isError?: boolean;
    };
    const text = res.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    await writeFile(join(EVIDENCE, "mcp", `${name}.txt`), text + "\n");
    return { text, res };
  };
  const saveIndex = save[0]!.index as number;
  const resolvedMoment = await api<{ id: string; number: number; atMs: number; viewerPath: string }>(
    `/api/resolve?ref=${encodeURIComponent("tape://1/@0:05")}`,
  );
  check(
    "GET /api/resolve resolves tape://1/@0:05 to /r/<id>?at=5000",
    resolvedMoment.id === created.id && resolvedMoment.number === 1 && resolvedMoment.viewerPath === `/r/${created.id}?at=5000`,
    JSON.stringify(resolvedMoment),
  );
  const openRes = await fetch(`${BASE}/open?ref=${encodeURIComponent(`tape://1#${saveIndex}`)}`, { redirect: "manual" });
  check(
    "GET /open redirects tape://1#<index> to /r/<id>?event=<index>",
    openRes.status === 302 && openRes.headers.get("location") === `/r/${created.id}?event=${saveIndex}`,
    JSON.stringify({ status: openRes.status, location: openRes.headers.get("location") }),
  );

  const list = await call("list_recordings", {});
  // Isolation: the MCP server lists exactly the recordings in this run's TAPE_HOME, using tape:// refs (no localhost URLs).
  const onDisk = (await readdir(join(env.TAPE_HOME!, "recordings"))).filter((n) => /^[a-z0-9]{6,32}$/.test(n)).sort();
  const listedIds = list.text
    .trim()
    .split("\n")
    .map((l) => l.match(/\(id: ([a-z0-9]+)\)/)?.[1] ?? "")
    .sort();
  check(
    "MCP list_recordings = this run's TAPE_HOME, using tape:// refs",
    listedIds.includes(created.id) &&
      JSON.stringify(listedIds) === JSON.stringify(onDisk) &&
      list.text
        .trim()
        .split("\n")
        .every((l) => l.startsWith("tape://") && !l.includes("http://localhost:")),
    list.text,
  );
  const queried = await call("list_recordings", { query: "db timeout" });
  check(
    "MCP list_recordings(query) searches event content and returns a match snippet",
    queried.text.includes("tape://1") && queried.text.includes("match:") && !queried.res.isError,
    queried.text,
  );
  const overview = await call("get_recording", { recording: "tape://1" });
  check(
    "MCP get_recording accepts tape://1 and header includes #1 and the generated title",
    typeof meta.title === "string" &&
      overview.text.includes(`# Tape #1: ${meta.title}`) &&
      overview.text.includes(`Ref: ${meta.ref} (id: ${created.id})`),
    overview.text.split("\n").slice(0, 6).join(" | "),
  );
  check(
    "MCP get_recording timeline has the 500 and the click",
    overview.text.includes("500") && overview.text.includes("Save changes") && !overview.res.isError,
    overview.text,
  );
  check(
    "MCP get_recording timeline has the tab switch",
    overview.text.includes(`Switched to tab "Settings" (${SITE}/?tab=other)`),
    overview.text,
  );
  const overviewLatest = await call("get_recording", { recording: "tape://latest" });
  check("MCP get_recording accepts tape://latest", overviewLatest.text === overview.text);
  const focusedEvent = await call("get_recording", { recording: `tape://1#${saveIndex}` });
  check(
    "MCP get_recording with #event anchor expands the failed request body at the top",
    focusedEvent.text.includes(`## Focused event (#${saveIndex})`) &&
      focusedEvent.text.includes('{"error":"db timeout"}') &&
      !focusedEvent.res.isError,
    focusedEvent.text.slice(0, 400),
  );
  const focusedMoment = await call("get_recording", { recording: "tape://1/@0:01" });
  check(
    "MCP get_recording with @time anchor focuses that moment and reports exact ms",
    focusedMoment.text.includes("## Focused moment (0:01)") &&
      focusedMoment.text.includes("Frame timestamp: 1000 ms") &&
      !focusedMoment.res.isError,
    focusedMoment.text.slice(0, 400),
  );
  const net = await call("get_network", {
    recording: `tape://1#${saveIndex}`,
  });
  check(
    "MCP get_network inherits #event anchor and returns POST /api/save → 500 with body",
    net.text.includes(`POST ${SITE}/api/save → 500`) && net.text.includes('{"error":"db timeout"}'),
    net.text,
  );
  const con = await call("get_console", {
    recording: "tape://1",
    logLevel: ["error"],
  });
  check("MCP get_console errors include the exception", con.text.includes("Boom after save"), con.text);
  if (speech) {
    const tr = await call("get_transcript", {
      recording: "tape://1",
      format: "text",
    });
    check("MCP get_transcript has the spoken words", /save/i.test(tr.text) && /timeout/i.test(tr.text), tr.text);
  }
  const anchoredFrame = await call("get_frames", {
    recording: "tape://1/@0:01",
    size: "small",
  });
  check(
    "MCP get_frames inherits @time anchor from tape://1/@0:01",
    anchoredFrame.res.content.filter((c) => c.type === "image").length === 1 && anchoredFrame.text.includes("Frame at 0:01.000 (1000 ms)"),
    anchoredFrame.text,
  );
  const frames = await call("get_frames", {
    recording: "tape://1",
    mode: "at",
    at: [1000, 2500],
    size: "small",
    saveTo: join(EVIDENCE, "frames"),
  });
  check(
    "MCP get_frames returns 2 JPEGs and saves them",
    frames.res.content.filter((c) => c.type === "image").length === 2 && frames.text.includes("Saved:"),
    frames.text,
  );
  const resources = await mcp.listResources();
  const templates = await mcp.listResourceTemplates();
  const readRes = await mcp.readResource({ uri: `tape://1#${saveIndex}` });
  const readText = (readRes.contents[0] as { text?: string } | undefined)?.text ?? "";
  check(
    "MCP exposes tape://latest and tape://{+ref} resources with anchor support",
    resources.resources.some((r) => r.uri === "tape://latest") &&
      resources.resources.some((r) => r.uri === meta.ref) &&
      templates.resourceTemplates.some((t) => t.uriTemplate === "tape://{+ref}") &&
      readText.includes(`## Focused event (#${saveIndex})`),
    JSON.stringify({ resources: resources.resources.map((r) => r.uri), templates: templates.resourceTemplates.map((t) => t.uriTemplate) }),
  );
  await mcp.close();

  // 10. The viewer, as a person opens the pasted link.
  const viewer = await context.newPage();
  // Every EventSource holds one of the six connections a browser allows per host, across all its tabs, so a page
  // opens one stream, not one per component.
  let streams = 0;
  viewer.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/stream") streams++;
  });
  await viewer.setViewportSize({ width: 1440, height: 900 });
  await viewer.goto(`http://localhost:${PORT}/r/${created.id}`);
  await viewer.locator("[data-event]").first().waitFor({ timeout: 10_000 });
  const rows = await viewer.locator("[data-event]").count();
  check("viewer /r/<id> renders event rows", rows > 0, rows);
  await viewer.waitForTimeout(1000);
  check("viewer /r/<id> opens one /api/stream connection", streams === 1, `${streams} stream requests`);

  // A rename from outside the page (an agent, another window) reaches the open viewer through the stream.
  const title = viewer.getByRole("textbox", { name: "Recording title" });
  const outside = `Renamed outside ${created.id}`;
  await api(`/api/recordings/${created.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: outside }),
  });
  const liveInViewer = await viewer
    .waitForFunction(
      (t) => (document.querySelector("textarea[aria-label='Recording title']") as HTMLTextAreaElement)?.value === t,
      outside,
      {
        timeout: 5000,
      },
    )
    .then(
      () => true,
      () => false,
    );
  check("viewer shows an outside rename without a reload", liveInViewer, await title.inputValue());
  check("viewer tab title follows the rename", (await viewer.title()) === `${outside} · Tape`, await viewer.title());

  // Renaming in the viewer saves through PATCH and keeps the typed title on screen.
  const typed = `Renamed in viewer ${created.id}`;
  await title.fill(typed);
  await title.press("Enter");
  let saved: string | undefined;
  for (let i = 0; i < 25 && saved !== typed; i++) {
    await sleep(200);
    saved = (await api<{ title?: string }>(`/api/recordings/${created.id}`)).title;
  }
  check("viewer rename saves to the daemon", saved === typed, saved);
  check("viewer keeps the saved title in the field", (await title.inputValue()) === typed, await title.inputValue());
  const failedRow = viewer.locator("[data-event='network']", { hasText: "500" }).first();
  check("viewer shows the 500 request", (await failedRow.count()) > 0);
  check("viewer shows the tab switch", (await viewer.locator("[data-event='tab']", { hasText: "Switched to" }).count()) > 0);

  // The player: no native controls; play/pause by button, click and keys; the TapeStrip is the seek bar.
  const vid = viewer.locator("video");
  const loaded = await vid.evaluate(
    (v: HTMLVideoElement) =>
      v.readyState >= 1 ||
      new Promise<boolean>((r) => {
        v.addEventListener("loadedmetadata", () => r(true), { once: true });
        v.addEventListener("error", () => r(false), { once: true });
        setTimeout(() => r(false), 10_000);
      }),
  );
  check("player: the video loads", loaded);
  const state = () =>
    vid.evaluate((v: HTMLVideoElement) => ({
      controls: v.controls,
      paused: v.paused,
      t: v.currentTime,
      duration: v.duration,
      muted: v.muted,
      volume: v.volume,
      rate: v.playbackRate,
      fullscreen: !!document.fullscreenElement?.contains(v),
      time: document.querySelector("[data-slot=time]")?.textContent ?? null,
      focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName,
    }));
  const near = (a: number, b: number) => Math.abs(a - b) < 0.3;
  const blur = () => viewer.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const key = async (k: string) => {
    await viewer.keyboard.press(k);
    await viewer.waitForTimeout(250);
    return state();
  };
  let ps = await state();
  check("player: the video has no native controls", ps.controls === false && ps.paused, JSON.stringify(ps));
  await viewer.getByRole("button", { name: "Play", exact: true }).click();
  await viewer.waitForTimeout(800);
  ps = await state();
  const pauseButton = await viewer.getByRole("button", { name: "Pause", exact: true }).count();
  check("player: the Play button plays the video", !ps.paused && ps.t > 0 && pauseButton === 1, JSON.stringify({ ...ps, pauseButton }));
  // While playing, the playhead moves every frame, not only on each timeupdate (about 4 a second).
  const heads = await viewer.evaluate(
    () =>
      new Promise<number[]>((done) => {
        const head = document.querySelector("[data-slot=playhead-time]")!.parentElement!;
        const xs: number[] = [];
        const tick = () => {
          xs.push(head.getBoundingClientRect().left);
          if (xs.length < 12) requestAnimationFrame(tick);
          else done(xs);
        };
        requestAnimationFrame(tick);
      }),
  );
  check("player: the playhead moves every frame while playing", new Set(heads).size >= 8, JSON.stringify(heads));
  // No blur: right after a click on a transport button, Space must still play and pause, not press that button again.
  const captions = viewer.getByRole("button", { name: "Captions", exact: true });
  const spacePaused = (await key("Space")).paused;
  await captions.click();
  const captionsOff = (await captions.getAttribute("aria-pressed")) === "false";
  const afterClick = await key("Space");
  const kPaused = (await key("k")).paused;
  const kPlayed = !(await key("k")).paused;
  await key("k");
  await captions.click();
  check(
    "player: Space and K play and pause, also right after clicking a transport button",
    spacePaused && captionsOff && !afterClick.paused && kPaused && kPlayed,
    JSON.stringify({ spacePaused, captionsOff, afterClick, kPaused, kPlayed }),
  );
  await vid.click();
  await viewer.waitForTimeout(250);
  const clickPlayed = !(await state()).paused;
  await vid.click();
  await viewer.waitForTimeout(250);
  const clickPaused = (await state()).paused;
  check("player: clicking the video plays and pauses it", clickPlayed && clickPaused, JSON.stringify({ clickPlayed, clickPaused }));

  const strip = viewer.getByRole("slider", { name: "Tape position" });
  const box = (await strip.boundingBox())!;
  const half = Math.max(1000, meta.durationMs) / 2000;
  await viewer.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await viewer.waitForTimeout(250);
  ps = await state();
  const clockOf = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  check(
    "player: clicking the TapeStrip seeks the video and the time readout",
    near(ps.t, half) && !!ps.time?.startsWith(clockOf(ps.t)),
    JSON.stringify({ ...ps, expected: half }),
  );
  // Focus is on the strip now: its own arrow handler steps 5 s, and the global one must not step again.
  const stripStep = (await key("ArrowRight")).t - ps.t;
  check(
    "player: → on the focused TapeStrip steps 5 s once",
    ps.focus === "Tape position" && near(stripStep, 5),
    JSON.stringify({ stripStep, focus: ps.focus }),
  );
  await blur();
  const steps = {
    end: (await key("End")).t,
    home: (await key("Home")).t,
    right: (await key("ArrowRight")).t,
    l: (await key("l")).t,
    j: (await key("j")).t,
  };
  check(
    "player: End and Home jump to the ends, → steps 5 s, L and J 10 s",
    Math.abs(steps.end - ps.duration) < 0.5 && steps.home === 0 && near(steps.right, 5) && near(steps.l, 15) && near(steps.j, 5),
    JSON.stringify({ ...steps, duration: ps.duration }),
  );
  // Clicking an event row seeks there and takes no focus (as in WebKit): the arrows step and Space plays.
  const row = viewer.locator("[data-event='tab']", { hasText: "Switched to" }).first().locator("> button");
  await row.click();
  await viewer.waitForTimeout(250);
  const rowT = (await state()).t;
  const rowStep = (await key("ArrowRight")).t - rowT;
  const rowSpace = !(await key("Space")).paused;
  await key("k");
  check("player: → and Space work right after clicking an event row", near(rowStep, 5) && rowSpace, JSON.stringify({ rowStep, rowSpace }));
  // Copy ref sits in the header; after a click there Space must still reach the player, and clipboard gets tape://1/...
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: `http://localhost:${PORT}` });
  await viewer.getByRole("button", { name: /^Copy ref/ }).click();
  const headerClip = await viewer.evaluate(() => navigator.clipboard.readText()).catch((err: Error) => `error: ${err.message}`);
  const copySpace = !(await key("Space")).paused;
  await key("k");
  check(
    "player: Copy ref copies tape://1/... and Space still plays right after clicking it",
    copySpace && headerClip.startsWith("tape://1/"),
    JSON.stringify({ copySpace, headerClip }),
  );
  // Shift+C and the transport button both copy the moment ref at the current playhead without triggering captions.
  await key("Home");
  await key("ArrowRight"); // 0:05
  await viewer.keyboard.press("Shift+C");
  await viewer.waitForTimeout(150);
  const momentClip = await viewer.evaluate(() => navigator.clipboard.readText()).catch((err: Error) => `error: ${err.message}`);
  await key("ArrowRight"); // 0:10
  await viewer.getByRole("button", { name: "Copy moment ref" }).click();
  await viewer.waitForTimeout(150);
  const momentBtnClip = await viewer.evaluate(() => navigator.clipboard.readText()).catch((err: Error) => `error: ${err.message}`);
  check(
    "player: Shift+C and Copy moment button copy tape://1/@0:05 and tape://1/@0:10",
    momentClip === "tape://1/@0:05" && momentBtnClip === "tape://1/@0:10",
    JSON.stringify({ momentClip, momentBtnClip }),
  );
  // Event row copy button and real pointer-driven drag-and-drop both produce tape://1#<index>.
  await failedRow.hover();
  await failedRow.getByRole("button", { name: `Copy tape://1#${saveIndex}` }).click();
  await viewer.waitForTimeout(150);
  const eventClip = await viewer.evaluate(() => navigator.clipboard.readText()).catch((err: Error) => `error: ${err.message}`);
  await viewer.evaluate(() => {
    const z = document.createElement("div");
    z.id = "tape-drop-zone";
    Object.assign(z.style, { position: "fixed", left: "16px", bottom: "16px", width: "160px", height: "80px", zIndex: "99999" });
    z.addEventListener("dragover", (e) => e.preventDefault());
    z.addEventListener("drop", (e) => {
      e.preventDefault();
      z.dataset.dropped = e.dataTransfer?.getData("text/plain") ?? "";
    });
    document.body.appendChild(z);
  });
  await failedRow.locator("> button").dragTo(viewer.locator("#tape-drop-zone"));
  const draggedEventRef = await viewer.evaluate(() => {
    const z = document.getElementById("tape-drop-zone");
    const val = z?.dataset.dropped ?? "";
    z?.remove();
    return val;
  });
  check(
    "viewer: event row copy button and pointer drag-and-drop emit tape://1#<index>",
    eventClip === `tape://1#${saveIndex}` && draggedEventRef === `tape://1#${saveIndex}`,
    JSON.stringify({ eventClip, draggedEventRef, expected: `tape://1#${saveIndex}` }),
  );
  // Clicking a transport button while editing the title still saves the title and hands the keys back to the player.
  // The rename steps above left a title, so select it first: the typed text replaces it.
  await viewer.getByRole("textbox", { name: "Recording title" }).click();
  await viewer.keyboard.press("ControlOrMeta+A");
  await viewer.keyboard.type("Player check");
  await viewer.getByRole("button", { name: "Play", exact: true }).click();
  await viewer.waitForTimeout(500);
  const savedTitle = (await api<{ title?: string }>(`/api/recordings/${created.id}`)).title;
  const titleSpace = (await key("Space")).paused;
  check(
    "player: clicking Play while editing the title saves it, then Space pauses",
    savedTitle === "Player check" && titleSpace,
    JSON.stringify({ savedTitle, titleSpace }),
  );
  // The volume slider keeps focus after a click, and the player's letter keys must still work.
  const volume = viewer.getByRole("slider", { name: "Volume" });
  if (await volume.isEnabled()) await volume.focus();
  else await blur();
  const mOn = (await key("m")).muted;
  const mOff = !(await key("m")).muted;
  check("player: M mutes and unmutes", mOn && mOff, JSON.stringify({ mOn, mOff, slider: await volume.isEnabled() }));
  await blur();
  if (speech) {
    const vol = { down: (await key("ArrowDown")).volume, up: (await key("ArrowUp")).volume };
    check("player: ↓ and ↑ change the volume by 10%", Math.abs(vol.down - 0.9) < 0.01 && Math.abs(vol.up - 1) < 0.01, JSON.stringify(vol));
  }
  const speedUp = [(await key(">")).rate, (await key(">")).rate];
  const speedDown = (await key("<")).rate;
  await viewer.getByRole("button", { name: /^Playback speed/ }).click();
  await viewer.getByRole("menuitemradio", { name: "2×" }).click();
  await viewer.waitForTimeout(250);
  const speedMenu = await state();
  const menuClosed = await viewer
    .getByRole("menu")
    .waitFor({ state: "hidden", timeout: 2000 })
    .then(
      () => true,
      () => false,
    );
  check(
    "player: < > and the speed menu set 1×, 1.5×, 2×",
    speedUp.join() === "1.5,2" && speedDown === 1.5 && speedMenu.rate === 2 && menuClosed,
    JSON.stringify({ speedUp, speedDown, speedMenu: speedMenu.rate, menuClosed }),
  );
  // Picking a speed with the mouse leaves no focus on the speed button, so Space plays instead of reopening the menu.
  await viewer.getByRole("button", { name: /^Playback speed/ }).click();
  await viewer.getByRole("menuitemradio", { name: "1×" }).click();
  // Space at once, while the menu is still animating out.
  const pickSpace = { played: !(await key("Space")).paused, menu: await viewer.getByRole("menu").count() };
  await key("k");
  check("player: Space plays right after picking a speed in the menu", pickSpace.played && pickSpace.menu === 0, JSON.stringify(pickSpace));
  // A pick closes the menu at once: two frames later it is gone, with no exit animation.
  await viewer.getByRole("button", { name: /^Playback speed/ }).click();
  await viewer.getByRole("menuitemradio", { name: "1.5×" }).click();
  const menuAfterPick = await viewer.evaluate(
    () =>
      new Promise<number>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done(document.querySelectorAll("[role=menu]").length))),
      ),
  );
  await key("<");
  check("player: the speed menu closes at once after a pick", menuAfterPick === 0, JSON.stringify({ menuAfterPick }));
  // The first tooltip waits for the pointer to rest; it does not flash open as the pointer passes.
  const tipShown = () =>
    viewer.evaluate(() =>
      [...document.querySelectorAll("[data-slot=tooltip-content]")].some(
        (t) => t.getClientRects().length > 0 && getComputedStyle(t).visibility !== "hidden",
      ),
    );
  await viewer.mouse.move(0, 0);
  await viewer.waitForTimeout(600);
  await viewer.getByRole("button", { name: /^(Mute|Unmute)$/ }).hover();
  await viewer.waitForTimeout(150);
  const tipEarly = await tipShown();
  await viewer.waitForTimeout(600);
  const tipLate = await tipShown();
  await viewer.mouse.move(0, 0);
  check("player: a tooltip opens after the pointer rests, not at once", !tipEarly && tipLate, JSON.stringify({ tipEarly, tipLate }));
  // A control the user clicks right after a pick keeps its focus: arrows on the volume slider change the volume, not the time.
  if (speech) {
    await viewer.getByRole("button", { name: /^Playback speed/ }).click();
    await viewer.getByRole("menuitemradio", { name: "1×" }).click();
    await viewer.getByRole("slider", { name: "Volume" }).locator("..").click();
    await viewer.waitForTimeout(300);
    const before = await state();
    const after = await key("ArrowLeft");
    await key("ArrowRight");
    await blur();
    check(
      "player: the volume slider keeps focus when clicked right after picking a speed",
      after.volume < before.volume && after.t === before.t,
      JSON.stringify({ before, after }),
    );
  }
  // Closing the menu with a click elsewhere (the picture) leaves no focus on the button either.
  await viewer.getByRole("button", { name: /^Playback speed/ }).click();
  await viewer.getByRole("menu").waitFor({ timeout: 2000 });
  await vid.click();
  await viewer.getByRole("menu").waitFor({ state: "hidden", timeout: 2000 });
  const outsideSpace = { played: !(await key("Space")).paused, menu: await viewer.getByRole("menu").count() };
  await key("k");
  check(
    "player: Space plays after closing the speed menu by clicking the picture",
    outsideSpace.played && outsideSpace.menu === 0,
    JSON.stringify(outsideSpace),
  );
  // From the keyboard, focus goes back to the speed button when the menu closes.
  await viewer.getByRole("button", { name: /^Playback speed/ }).focus();
  await viewer.keyboard.press("Enter");
  await viewer.getByRole("menu").waitFor({ timeout: 2000 });
  await viewer.keyboard.press("Escape");
  await viewer.getByRole("menu").waitFor({ state: "hidden", timeout: 2000 });
  const menuFocus = (await state()).focus;
  check("player: closing the speed menu with Esc returns focus to its button", !!menuFocus?.startsWith("Playback speed"), menuFocus);
  await blur();
  for (const [name, box] of [
    ["filter", viewer.getByRole("textbox", { name: "Filter events" })],
    ["title", viewer.getByRole("textbox", { name: "Recording title" })],
  ] as const) {
    await box.click();
    const before = await state();
    await viewer.keyboard.type("km ");
    await viewer.waitForTimeout(250);
    const after = await state();
    const typed = await box.inputValue();
    for (let i = 0; i < 3; i++) await viewer.keyboard.press("Backspace");
    check(
      `player: shortcuts are ignored while the ${name} has focus`,
      after.paused === before.paused && after.muted === before.muted && typed.includes("km "),
      JSON.stringify({ before, after, typed }),
    );
  }
  await blur();

  // View modes (design in issue #9): theater, side panel, tape sizes, captions, full screen. Each mode keeps its own panel.
  const layout = () =>
    viewer.evaluate(() => {
      const root = document.querySelector<HTMLElement>(".viewer")!;
      const shown = (sel: string) => (document.querySelector(sel)?.getClientRects().length ?? 0) > 0;
      return {
        mode: root.dataset.mode,
        tape: root.dataset.tape,
        idle: "idle" in root.dataset,
        panel: shown(".v-panel"),
        strip: shown(".v-tape") ? document.querySelector(".v-tape")!.getAttribute("data-variant") : null,
        dock: shown(".v-dock"),
        range: document.querySelector("[data-slot=dock-range]")?.textContent ?? null,
        titleInHeader: !!document.querySelector(".v-hdr")?.textContent?.includes("Player check"),
        caption: !!document.querySelector("[data-slot=caption]"),
        full: !!document.fullscreenElement,
      };
    });
  const view = async (k: string) => {
    await viewer.keyboard.press(k);
    await viewer.waitForTimeout(300);
    return layout();
  };
  const theater = await view("t");
  if (theater.mode === "theater") await viewer.screenshot({ path: join(EVIDENCE, "ui", "recording-theater.png") });
  const fromTheater = await view("t");
  check(
    "view: T switches to theater (title in the header, side panel closed) and back",
    theater.mode === "theater" && theater.titleInHeader && !theater.panel && fromTheater.mode === "default" && fromTheater.panel,
    JSON.stringify({ theater, fromTheater }),
  );
  const panelSteps = [await view("p"), await view("t"), await view("p"), await view("t")];
  const panelBack = await view("p");
  check(
    "view: P toggles the side panel, and each mode remembers its own",
    panelSteps.map((s) => `${s.mode}:${s.panel}`).join() === "default:false,theater:false,theater:true,default:false" && panelBack.panel,
    JSON.stringify(panelSteps.map((s) => [s.mode, s.panel])),
  );
  await viewer.getByRole("radio", { name: "Tape: bar" }).click();
  await viewer.waitForTimeout(250);
  const bar = await layout();
  await viewer.getByRole("radio", { name: "Tape: tracks" }).click();
  await viewer.waitForTimeout(250);
  const tracks = await layout();
  // Arrow keys on a focused tape size move the choice, as in any radio group, and do not seek.
  await viewer.getByRole("radio", { name: "Tape: tracks" }).focus();
  const beforeArrow = (await state()).t;
  const arrowed = await view("ArrowLeft");
  const arrowSeek = (await state()).t - beforeArrow;
  await view("ArrowRight");
  await blur();
  check(
    "view: the tape size buttons switch the TapeStrip between bar and tracks; arrows move between them",
    bar.tape === "bar" &&
      bar.strip === "bar" &&
      tracks.tape === "tracks" &&
      tracks.strip === "tracks" &&
      arrowed.tape === "bar" &&
      arrowSeek === 0,
    JSON.stringify({ bar, tracks, arrowed: arrowed.tape, arrowSeek }),
  );
  // Each mode keeps its own tape size: bar in theater, tracks back in default.
  await view("t");
  await viewer.getByRole("radio", { name: "Tape: bar" }).click();
  const tapeModes = [(await view("t")).tape, (await view("t")).tape];
  await viewer.getByRole("radio", { name: "Tape: tracks" }).click();
  await view("t");
  check("view: each mode remembers its own tape size", tapeModes.join() === "tracks,bar", JSON.stringify(tapeModes));
  await view("="); // the zoom keys do nothing while the tape is collapsed
  const expanded = await view("e");
  const zoomed = await view("=");
  const fitted = await view("0");
  check(
    "view: E opens the expanded tape; + zooms in and 0 fits the whole recording",
    expanded.dock &&
      expanded.strip === null &&
      !expanded.range?.includes(" of ") &&
      !!zoomed.range?.includes(" of ") &&
      fitted.range === expanded.range,
    JSON.stringify({ expanded, zoomed: zoomed.range, fit: fitted.range }),
  );
  const canvas = (await viewer.locator("[data-slot=dock-canvas]").boundingBox())!;
  await viewer.mouse.click(canvas.x + canvas.width * 0.75, canvas.y + canvas.height - 10);
  await viewer.waitForTimeout(250);
  const dockSeek = (await state()).t;
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "recording-expanded.png") });
  const collapsed = await view("e");
  check(
    "view: clicking the expanded tape seeks; E collapses it again",
    Math.abs(dockSeek - ps.duration * 0.75) < 0.5 && !collapsed.dock && collapsed.strip === "tracks",
    JSON.stringify({ dockSeek, expected: ps.duration * 0.75, collapsed }),
  );
  if (speech) {
    // The voiceover is spoken around 0:01–0:03 of the test clip.
    await vid.evaluate((v: HTMLVideoElement) => (v.currentTime = 2.5));
    await viewer.waitForTimeout(300);
    const cap = { on: (await layout()).caption, off: (await view("c")).caption, back: (await view("c")).caption };
    check("view: the voiceover caption shows on the picture and C hides it", cap.on && !cap.off && cap.back, JSON.stringify(cap));
    // Switching the tape size in full screen re-lays out the caption at once, with no slide.
    await view("f");
    await viewer.keyboard.press("e");
    const capAnims = await viewer.evaluate(
      () =>
        new Promise<number>((done) =>
          requestAnimationFrame(() => done(document.querySelector("[data-slot=caption]")?.getAnimations().length ?? -1)),
        ),
    );
    await viewer.waitForTimeout(300);
    await view("e");
    await view("f");
    check("view: E in full screen moves the caption without animating it", capAnims === 0, JSON.stringify({ capAnims }));
  }
  // The sheet is a keyboard toggle: it appears and goes at once, with no fade or zoom.
  const sheetAnims = () =>
    viewer.evaluate(
      () =>
        new Promise<number>((done) =>
          requestAnimationFrame(() =>
            done(
              document
                .getAnimations()
                .filter(
                  (a) => a instanceof CSSAnimation && (a.effect as KeyframeEffect).target?.closest("[role=dialog], [data-slot^=dialog]"),
                ).length,
            ),
          ),
        ),
    );
  await viewer.keyboard.press("?");
  const sheetIn = await sheetAnims();
  await viewer.waitForTimeout(300);
  const sheet = await viewer.getByRole("dialog", { name: "Keyboard" }).isVisible();
  await viewer.keyboard.press("Escape");
  const sheetOut = await sheetAnims();
  await viewer.waitForTimeout(300);
  const sheetClosed = (await viewer.getByRole("dialog").count()) === 0;
  check(
    "view: the shortcut sheet opens and closes without animation",
    sheetIn === 0 && sheetOut === 0,
    JSON.stringify({ sheetIn, sheetOut }),
  );
  check("view: ? opens the shortcut sheet and Esc closes it", sheet && sheetClosed, JSON.stringify({ sheet, sheetClosed }));
  const failedChip = viewer.getByRole("button", { name: /^Failed \d+$/ });
  const failedN = Number((await failedChip.textContent())?.match(/\d+/)?.[0]);
  const allRows = await viewer.locator("[data-event]").count();
  await failedChip.click();
  const failedRows = await viewer.locator("[data-event]").count();
  await failedChip.click();
  const rowsBack = await viewer.locator("[data-event]").count();
  check(
    "view: the Failed chip shows only failed requests and errors",
    failedRows === failedN && failedN > 0 && rowsBack === allRows,
    JSON.stringify({ failedN, failedRows, allRows, rowsBack }),
  );

  // Full screen: the whole viewer, the controls float over the picture and hide after 2.6 s idle while playing.
  await key("Home");
  const fsOn = await view("f");
  await key("Space");
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "recording-fullscreen.png") });
  await viewer.waitForTimeout(3200);
  const controls = () =>
    viewer.evaluate(() => ({
      idle: "idle" in document.querySelector<HTMLElement>(".viewer")!.dataset,
      opacity: getComputedStyle(document.querySelector(".v-ctl")!).opacity,
      cursor: getComputedStyle(document.querySelector("video")!).cursor,
    }));
  const rested = await controls();
  await viewer.mouse.move(400, 300);
  await viewer.mouse.move(420, 320);
  await viewer.waitForTimeout(400);
  const moved = await controls();
  const idle = rested.idle && rested.opacity === "0" && rested.cursor === "none";
  const awake = !moved.idle && moved.opacity === "1" && moved.cursor !== "none";
  // A key brings the controls back at once: the next frame is fully opaque, with no fade in.
  await viewer.waitForTimeout(3200);
  const restedAgain = await controls();
  await viewer.keyboard.press("ArrowRight");
  const keyWake = await viewer.evaluate(
    () => new Promise<string>((done) => requestAnimationFrame(() => done(getComputedStyle(document.querySelector(".v-ctl")!).opacity))),
  );
  check(
    "view: a key in full screen brings idle controls back at once",
    restedAgain.idle && keyWake === "1",
    JSON.stringify({ restedAgain, keyWake }),
  );
  await key("k");
  const fsOff = await view("Escape");
  check(
    "view: F enters full screen, the controls hide when idle and come back on mouse move, Esc leaves",
    fsOn.full && fsOn.mode === "full" && idle && awake && !fsOff.full && fsOff.mode === "default",
    JSON.stringify({ fsOn, rested, moved, fsOff }),
  );
  const fsKey = [(await view("f")).full, (await view("f")).full];
  check("player: F enters and leaves full screen", fsKey.join() === "true,false", JSON.stringify(fsKey));
  // Full screen with the expanded tape: the controls keep the page theme's background, not the black stage behind them.
  await view("f");
  const workspace = await view("e");
  const ctlBackground = await viewer.evaluate(() => getComputedStyle(document.querySelector(".v-ctl")!).backgroundColor);
  await view("e");
  await view("f");
  check(
    "view: full screen with the expanded tape keeps the controls on the theme background",
    workspace.full && workspace.dock && !/^rgba?\(0, 0, 0(, 1)?\)$/.test(ctlBackground) && ctlBackground !== "rgba(0, 0, 0, 0)",
    JSON.stringify({ ctlBackground, full: workspace.full, dock: workspace.dock }),
  );
  // A long title: the full-screen top bar truncates the title and shows each fact whole or not at all, never cut.
  const titleBox = viewer.getByRole("textbox", { name: "Recording title" });
  await titleBox.fill(`Player check: ${"checkout fails after applying the discount code on the storefront, ".repeat(3)}`);
  await blur();
  await viewer.waitForTimeout(300);
  await view("f");
  await viewer.mouse.move(400, 300);
  await viewer.waitForTimeout(300);
  const facts = await viewer.evaluate(() => {
    const box = document.querySelector(".v-topbar [data-slot=facts]")!.getBoundingClientRect();
    return [...document.querySelectorAll(".v-topbar [data-slot=facts] > span")].map((f) => {
      const r = f.getBoundingClientRect();
      const shown = r.top < box.bottom;
      return { text: f.textContent, shown, cut: shown && (f.scrollWidth > f.clientWidth + 1 || r.right > box.right + 1) };
    });
  });
  await view("f");
  check(
    "view: a long title in the full-screen top bar never cuts a fact",
    facts.some((f) => f.shown) && facts.every((f) => !f.cut),
    JSON.stringify(facts),
  );
  await viewer.getByRole("button", { name: "Full screen", exact: true }).hover();
  await viewer.waitForTimeout(300);
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "recording-player.png") });
  await viewer.mouse.move(0, 0);

  if (await failedRow.count()) await failedRow.locator("button").first().click();
  await viewer.waitForTimeout(500);
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "recording.png") });

  // The playhead follows playback every frame. Driven by timeupdate it stepped about four times a second.
  const playhead = await viewer.evaluate(async () => {
    const video = document.querySelector("video")!;
    video.muted = true;
    video.currentTime = 0;
    await video.play();
    const head = document.querySelector("[role=slider] .bg-record")!.parentElement!;
    const seen: string[] = [];
    const start = performance.now();
    await new Promise<void>((done) => {
      const tick = () => {
        seen.push(getComputedStyle(head).transform);
        if (performance.now() - start < 1500) requestAnimationFrame(tick);
        else done();
      };
      requestAnimationFrame(tick);
    });
    video.pause();
    return { frames: seen.length, positions: new Set(seen).size };
  });
  check("playhead moves every frame during playback", playhead.positions >= Math.min(20, playhead.frames * 0.5), JSON.stringify(playhead));

  // Deep-link anchoring: /open?ref=tape://1/@0:05 seeks the video, and /open?ref=tape://1#<index> opens that event.
  const deepPage = await context.newPage();
  await deepPage.goto(`http://localhost:${PORT}/open?ref=${encodeURIComponent("tape://1/@0:05")}`);
  await deepPage.locator("video").waitFor({ timeout: 10_000 });
  const deepTime = await deepPage
    .waitForFunction(
      () => {
        const v = document.querySelector("video") as HTMLVideoElement | null;
        return v && v.readyState >= 1 && Math.abs(v.currentTime - 5) < 0.5 ? v.currentTime : false;
      },
      undefined,
      { timeout: 10_000 },
    )
    .then(
      () => true,
      () => false,
    );
  check("viewer deep-link /open?ref=tape://1/@0:05 seeks to 0:05", deepTime);
  await deepPage.goto(`http://localhost:${PORT}/open?ref=${encodeURIComponent(`tape://1#${saveIndex}`)}`);
  const deepExpanded = await deepPage
    .locator(`[data-key="e${saveIndex}"] > button[aria-expanded="true"]`)
    .waitFor({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  const expectedEventS = Math.max(0, ((save[0]!.ms as number) - 300) / 1000);
  const deepEventSeek = await deepPage
    .waitForFunction(
      (targetS) => {
        const v = document.querySelector("video") as HTMLVideoElement | null;
        return v && v.readyState >= 1 && Math.abs(v.currentTime - targetS) < 0.6;
      },
      expectedEventS,
      { timeout: 10_000 },
    )
    .then(
      () => true,
      () => false,
    );
  check("viewer deep-link /open?ref=tape://1#<index> seeks and auto-expands that event row", deepExpanded && deepEventSeek);
  await deepPage.close();

  streams = 0;
  await viewer.goto(`http://localhost:${PORT}/`);
  const card = viewer.locator(`a[href="/r/${created.id}"]`);
  const listedInLibrary = await card.waitFor({ timeout: 10_000 }).then(
    () => true,
    () => false,
  );
  check("library lists the recording", listedInLibrary && (await card.count()) === 1);
  await viewer.waitForTimeout(1000);
  check("library opens one /api/stream connection", streams === 1, `${streams} stream requests`);
  const liveTitle = `Listed live ${created.id}`;
  await api(`/api/recordings/${created.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: liveTitle }),
  });
  const liveInLibrary = await card
    .filter({ hasText: liveTitle })
    .waitFor({ timeout: 5000 })
    .then(
      () => true,
      () => false,
    );
  check("library shows a rename without a reload", liveInLibrary, await card.textContent());
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "library.png") });

  // Copy ref confirms on the button itself, copies the tape:// ref, and dragging the card carries the same ref.
  const expectedRef = (await api<{ ref: string }>(`/api/recordings/${created.id}`)).ref;
  const copyButton = viewer.getByRole("button", { name: "Copy ref for an agent" }).first();
  await copyButton.click();
  const confirmed = await copyButton
    .locator("[aria-live=polite]", { hasText: "Copied" })
    .waitFor({ state: "attached", timeout: 2_000 })
    .then(
      () => true,
      () => false,
    );
  const clipboard = await viewer.evaluate(() => navigator.clipboard.readText()).catch((err: Error) => `error: ${err.message}`);
  await viewer.evaluate(() => {
    const z = document.createElement("div");
    z.id = "tape-card-drop";
    Object.assign(z.style, { position: "fixed", right: "16px", bottom: "16px", width: "160px", height: "80px", zIndex: "99999" });
    z.addEventListener("dragover", (e) => e.preventDefault());
    z.addEventListener("drop", (e) => {
      e.preventDefault();
      z.dataset.dropped = e.dataTransfer?.getData("text/plain") ?? "";
    });
    document.body.appendChild(z);
  });
  await viewer.locator("[data-slot=card]").first().dragTo(viewer.locator("#tape-card-drop"));
  const draggedCardRef = await viewer.evaluate(() => {
    const z = document.getElementById("tape-card-drop");
    const val = z?.dataset.dropped ?? "";
    z?.remove();
    return val;
  });
  check(
    "library Copy ref confirms on the button, copies tape://1/<slug>, and pointer drag-and-drop emits the same ref",
    confirmed && clipboard === expectedRef && expectedRef.startsWith("tape://1/") && draggedCardRef === expectedRef,
    JSON.stringify({ confirmed, clipboard, draggedCardRef, expectedRef }),
  );
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "library-copied.png") });

  // Local AI titles dialog: status, privacy note, and agent setup prompt (plus 1-click pull when Ollama runs).
  const titlesBtn = viewer.getByRole("button", { name: /titles/i });
  await titlesBtn.click();
  const titlesDialog = viewer.getByRole("dialog", { name: "Local AI titles" });
  const dialogLoaded = await titlesDialog
    .getByText(/public weights only/i)
    .waitFor({ timeout: 5_000 })
    .then(
      () => true,
      () => false,
    );
  const dialogText = dialogLoaded ? ((await titlesDialog.textContent()) ?? "") : ((await titlesDialog.textContent().catch(() => "")) ?? "");
  check(
    "Local AI titles dialog shows engine status and privacy guarantee",
    dialogLoaded && dialogText.includes("public weights only") && /Apple FoundationModels|Local Ollama|Basic fallback/.test(dialogText),
    dialogText.slice(0, 240),
  );
  // Wait for the dialog's open animation to finish before screenshotting.
  await titlesDialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "titles.png") });
  check("Local AI titles dialog shares the page's one /api/stream", streams === 1, `${streams} stream requests`);
  // Without an AI engine the dialog offers the setup prompt; Copy prompt confirms on the button and copies it.
  const titleStatus = await api<{ setup: { agentPrompt: string } }>("/api/titles");
  const copyPrompt = titlesDialog.getByRole("button", { name: "Copy prompt" });
  if (await copyPrompt.count()) {
    await copyPrompt.click();
    const promptConfirmed = await copyPrompt
      .getByText("Copied", { exact: true })
      .waitFor({ state: "visible", timeout: 2_000 })
      .then(
        () => true,
        () => false,
      );
    const promptClip = await viewer.evaluate(() => navigator.clipboard.readText()).catch((err: Error) => `error: ${err.message}`);
    check(
      "Local AI titles Copy prompt confirms on the button and copies the setup prompt",
      promptConfirmed && promptClip === titleStatus.setup.agentPrompt,
      JSON.stringify({ promptConfirmed, promptClip: promptClip.slice(0, 80) }),
    );
  } else console.log("Local AI titles: an AI engine is active, so there is no setup prompt to copy");
  await titlesDialog.getByRole("button", { name: "Done" }).click();
  await titlesDialog.waitFor({ state: "hidden", timeout: 5_000 });

  // 10b. The narrowest phone width: nothing may push the page sideways or clip a card.
  await viewer.setViewportSize({ width: 320, height: 700 });
  await card.waitFor({ timeout: 10_000 });
  // The card must stay inside main's padding, not just inside the viewport: a 300px card in a 280px column clips its border.
  const fit = await card.evaluate((a) => {
    const main = document.querySelector("main")!;
    const column = main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight);
    return {
      cardRight: a.closest("[data-slot=card]")!.getBoundingClientRect().right,
      column,
    };
  });
  check("library card fits a 320px viewport", fit.cardRight <= fit.column, JSON.stringify(fit));
  await viewer.screenshot({
    path: join(EVIDENCE, "ui", "library-320.png"),
    fullPage: true,
  });
  await viewer.goto(`http://localhost:${PORT}/r/${created.id}`);
  await viewer.locator("[data-event]").first().waitFor({ timeout: 10_000 });
  const sideways = await viewer.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("viewer /r/<id> has no horizontal overflow at 320px", sideways <= 0, `${sideways}px wider than the viewport`);
  const tabFade = await viewer
    .locator("[data-slot=tabs-list]")
    .first()
    .evaluate((t) => ({
      overflows: t.scrollWidth > t.clientWidth,
      faded: t.hasAttribute("data-more-end") && getComputedStyle(t).maskImage !== "none",
    }));
  check("viewer at 320px fades the edge of side panel tabs that scroll", !tabFade.overflows || tabFade.faded, JSON.stringify(tabFade));
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "recording-320.png"), fullPage: true });
  // A browser tab has its own Back and Forward; the header shows them only in the Tape window.
  check(
    "header has no Back/Forward buttons in a browser tab",
    (await viewer.getByRole("button", { name: /^(Back|Forward)$/ }).count()) === 0,
  );

  // 10c. Back and Forward in the Tape window's header. The page talks to a stand-in for the Swift bridge that
  //      does what MainWindow.swift does: answers the "history" query and, on every change of canGoBack /
  //      canGoForward (KVO there, the Navigation API here), dispatches `tape:history`. The app opens /setup and
  //      /doctor (menu, tape://) with a full load, so the journey does too; in-page links push onto the same history.
  //      Clicking through the real window, ⌘[ / ⌘] and the swipe are a human step.
  function windowBridge() {
    const w = window as unknown as Record<string, unknown>;
    const n = w.navigation as EventTarget & {
      canGoBack: boolean;
      canGoForward: boolean;
    };
    const state = () => ({
      canGoBack: n.canGoBack,
      canGoForward: n.canGoForward,
    });
    w.tapeNative = Object.freeze({ version: "journey" });
    w.webkit = {
      messageHandlers: {
        tape: { postMessage: () => {} },
        tapeQuery: {
          postMessage: async (q: { type: string }) =>
            q.type === "history" ? state() : q.type === "permissions" ? { microphone: "granted", screen: "granted" } : null,
        },
      },
    };
    n.addEventListener("currententrychange", () => window.dispatchEvent(new CustomEvent("tape:history", { detail: state() })));
  }
  const nav = await context.newPage();
  await nav.setViewportSize({ width: 1280, height: 360 });
  await nav.addInitScript(windowBridge);
  const navBack = nav.getByRole("button", { name: "Back", exact: true });
  const navForward = nav.getByRole("button", { name: "Forward", exact: true });
  const navHeading = () =>
    nav
      .locator("h1")
      .first()
      .textContent({ timeout: 2_000 })
      .catch(() => null);
  const navState = async () => ({
    path: new URL(nav.url()).pathname,
    heading: (await navHeading())?.trim() ?? null,
    back: await navBack.isEnabled({ timeout: 2_000 }).catch(() => null),
    forward: await navForward.isEnabled({ timeout: 2_000 }).catch(() => null),
    scrollY: await nav.evaluate(() => Math.round(window.scrollY)),
  });
  type NavState = Awaited<ReturnType<typeof navState>>;
  const navSettles = async (ok: (s: NavState) => boolean) => {
    let s = await navState();
    for (const end = Date.now() + 5_000; !ok(s) && Date.now() < end; s = await navState()) await sleep(100);
    return s;
  };
  await nav.goto(`http://localhost:${PORT}/`);
  const navCard = nav.locator(`a[href="/r/${created.id}"]`);
  await navCard.waitFor({ timeout: 10_000 });
  const atStart = await navSettles((s) => s.back === false && s.forward === false);
  // Scrolled down the library, so going back has a position to return to.
  const listY = await nav.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return Math.round(window.scrollY);
  });
  await navCard.click();
  await nav.locator("[data-event]").first().waitFor({ timeout: 10_000 });
  const onRecording = await navSettles((s) => s.back === true && s.forward === false);
  await nav.screenshot({
    path: join(EVIDENCE, "ui", "header-back-forward.png"),
    clip: { x: 0, y: 0, width: 1280, height: 120 },
  });
  if (onRecording.back) await navBack.click();
  const backInLibrary = await navSettles((s) => s.path === "/" && s.forward === true && s.scrollY === listY);
  const libraryShown = await nav.getByRole("heading", { name: "Recordings" }).isVisible();
  if (backInLibrary.forward) await navForward.click();
  const forwardAgain = await navSettles((s) => s.path === `/r/${created.id}` && s.back === true && s.forward === false);
  check(
    "window header: Back/Forward follow the app's history state, Back returns to the library at its scroll position, Forward to the recording",
    atStart.back === false &&
      atStart.forward === false &&
      listY > 0 &&
      onRecording.path === `/r/${created.id}` &&
      onRecording.back === true &&
      onRecording.forward === false &&
      backInLibrary.path === "/" &&
      libraryShown &&
      backInLibrary.back === false &&
      backInLibrary.forward === true &&
      backInLibrary.scrollY === listY &&
      forwardAgain.path === `/r/${created.id}` &&
      forwardAgain.back === true &&
      forwardAgain.forward === false,
    JSON.stringify({
      atStart,
      listY,
      onRecording,
      backInLibrary,
      libraryShown,
      forwardAgain,
    }),
  );

  // Recording → /setup (full load) → Library (in-page) → /doctor (full load), then Back to the recording and
  // Forward to /doctor again. Each stop must show its page (the router's store follows popstate) and the right buttons.
  const SETUP = "Set up Tape";
  const DOCTOR = "Doctor";
  const at = (path: string, heading: string | null, back: boolean, forward: boolean) => (s: NavState) =>
    s.path === path && (heading === null || s.heading === heading) && s.back === back && s.forward === forward;
  const recPath = `/r/${created.id}`;
  const trail: { step: string; ok: boolean; state: NavState }[] = [];
  const stop = async (step: string, ok: (s: NavState) => boolean) => {
    const state = await navSettles(ok);
    trail.push({ step, ok: ok(state), state });
  };
  await nav.goto(`http://localhost:${PORT}/setup`);
  await stop("open /setup", at("/setup", SETUP, true, false));
  await nav.getByRole("button", { name: "Library", exact: true }).click();
  await stop("Library from /setup", at("/", "Recordings", true, false));
  await nav.goto(`http://localhost:${PORT}/doctor`);
  await stop("open /doctor", at("/doctor", DOCTOR, true, false));
  for (const [step, ok] of [
    ["Back to the library", at("/", "Recordings", true, true)],
    ["Back to /setup", at("/setup", SETUP, true, true)],
  ] as const) {
    await navBack.click({ timeout: 2_000 }).catch(() => {}); // a missing button fails the stop below
    await stop(step, ok);
  }
  await navBack.click({ timeout: 2_000 }).catch(() => {}); // a missing button fails the stop below
  await nav
    .locator("[data-event]")
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  const recState = await navSettles((s) => s.path === recPath && s.back === true && s.forward === true);
  const recRows = await nav.locator("[data-event]").count();
  trail.push({
    step: "Back to the recording",
    ok: recState.path === recPath && recState.back === true && recState.forward === true && recRows > 0,
    state: recState,
  });
  for (const [step, ok] of [
    ["Forward to /setup", at("/setup", SETUP, true, true)],
    ["Forward to the library", at("/", "Recordings", true, true)],
    ["Forward to /doctor", at("/doctor", DOCTOR, true, false)],
  ] as const) {
    await navForward.click({ timeout: 2_000 }).catch(() => {}); // a missing button fails the stop below
    await stop(step, ok);
  }
  check(
    "window header: Back/Forward walk library → recording → /setup → library → /doctor and back, each page rendered",
    trail.length === 9 && trail.every((t) => t.ok),
    JSON.stringify(trail),
  );
  await nav.close();

  // 10d. A cold load on Slow 4G (DevTools' preset), cache disabled: each page must hold still while its data,
  //      fonts and video arrive. Sums the Layout Instability API's layout-shift entries, as CLS does.
  const coldLoadCls = async (
    path: string,
    ready: string,
    base = `http://localhost:${PORT}`,
    width = 1440,
    init?: () => void,
    track?: string,
  ) => {
    const slow = await context.newPage();
    if (init) await slow.addInitScript(init);
    await slow.setViewportSize({ width, height: 900 });
    const cdp = await context.newCDPSession(slow);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 562.5,
      downloadThroughput: (1.6 * 1024 * 1024 * 0.9) / 8,
      uploadThroughput: (750 * 1024 * 0.9) / 8,
    });
    await slow.addInitScript(() => {
      const w = window as unknown as { __cls: number; __shifts: string[] };
      w.__cls = 0;
      w.__shifts = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as {
          value: number;
          hadRecentInput: boolean;
          sources: { node?: Node }[];
        }[]) {
          if (e.hadRecentInput) continue;
          w.__cls += e.value;
          const nodes = e.sources.map((s) => {
            const el = s.node as Element | undefined;
            return el?.tagName
              ? `${el.tagName.toLowerCase()}${el.getAttribute("data-slot") ? `[${el.getAttribute("data-slot")}]` : ""}`
              : "?";
          });
          w.__shifts.push(`${e.value.toFixed(4)} ${nodes.join(",")}`);
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    // A centred dialog grows by its transform, which the Layout Instability API does not count: for `track`,
    // record the element's box every frame once its open animation is over.
    if (track)
      await slow.addInitScript((sel) => {
        const w = window as unknown as { __boxes: string[] };
        w.__boxes = [];
        const frame = () => {
          const el = document.querySelector(sel);
          if (el && !el.getAnimations({ subtree: true }).some((a) => a.playState === "running")) {
            const r = el.getBoundingClientRect();
            const box = `${Math.round(r.top)},${Math.round(r.height)}`;
            if (w.__boxes.at(-1) !== box) w.__boxes.push(box);
          }
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      }, track);
    await slow.goto(`${base}${path}`);
    await slow.locator(ready).first().waitFor({ timeout: 60_000 });
    await slow.waitForTimeout(3000);
    const result = await slow.evaluate(() => {
      const w = window as unknown as { __cls: number; __shifts: string[]; __boxes?: string[] };
      return { cls: w.__cls, shifts: w.__shifts, boxes: w.__boxes ?? [] };
    });
    await slow.close();
    return result;
  };
  // The viewer may shift by a sliver when the video is not 16:10 (the placeholder's shape before meta arrives);
  // pages without media hold still.
  const clsCheck = async (name: string, path: string, ready: string, max: number, base?: string, width?: number, init?: () => void) => {
    const { cls, shifts } = await coldLoadCls(path, ready, base, width, init);
    check(`${name} loads on Slow 4G with CLS < ${max}`, cls < max, `CLS ${cls.toFixed(4)}${shifts.length ? `; ${shifts.join("; ")}` : ""}`);
  };
  await clsCheck("viewer /r/<id>", `/r/${created.id}`, "[data-event]", 0.05);
  await clsCheck("library /", "/", `a[href="/r/${created.id}"]`, 0.01);
  await clsCheck("setup /setup", "/setup", "[data-model='whisper']", 0.01);
  await clsCheck("doctor /doctor", "/doctor", "[data-testid='setup-extension'][data-done='true']", 0.01);
  // In the Tape window the header also holds Back/Forward and Record; their slots are there from the first paint.
  await clsCheck(
    "library / in the Tape window (bridge stand-in)",
    "/",
    `a[href="/r/${created.id}"]`,
    0.01,
    undefined,
    undefined,
    windowBridge,
  );
  // /titles opens the Local AI titles dialog over the library. It must open at its final size once /api/titles
  // answers, not grow from a spinner: its box (top, height) takes one value from the first settled frame on.
  {
    const { cls, boxes } = await coldLoadCls(
      "/titles",
      "[data-testid='local-titles'] [data-slot='item']",
      undefined,
      1440,
      undefined,
      "[data-testid='local-titles']",
    );
    check(
      "library /titles opens the Local AI titles dialog at its final size on Slow 4G (CLS < 0.01, one box)",
      cls < 0.01 && boxes.length === 1,
      `CLS ${cls.toFixed(4)}; boxes (top,height): ${boxes.join(" → ")}`,
    );
  }

  // 11. First run on a fresh Mac: a second isolated daemon with an empty TAPE_HOME and HOME, its model
  //     URLs pointed at a local fixture (never the 1.6 GB download). The setup screen downloads through
  //     a checksum failure, an interrupted connection and a resume; a recording made before the model
  //     waits for its transcript.
  const MODEL = randomBytes(2 * 1024 * 1024 + 123);
  const VAD = randomBytes(8192);
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  let modelMode: "corrupt" | "cut" | "ok" = "corrupt";
  const modelRanges: string[] = [];
  models = createServer(async (req, res) => {
    const body = req.url === "/model.bin" ? MODEL : req.url === "/vad.bin" ? VAD : null;
    if (!body) return res.writeHead(404).end();
    const m = req.headers.range?.match(/^bytes=(\d+)-$/);
    const start = m ? Number(m[1]) : 0;
    if (req.url === "/model.bin") modelRanges.push(req.headers.range ?? "");
    let slice = body.subarray(start);
    if (req.url === "/model.bin" && modelMode === "corrupt") {
      slice = Buffer.from(slice);
      slice[slice.length - 1]! ^= 0xff;
    }
    res.writeHead(m ? 206 : 200, {
      "content-length": slice.length,
      ...(m
        ? {
            "content-range": `bytes ${start}-${body.length - 1}/${body.length}`,
          }
        : {}),
    });
    if (req.url !== "/model.bin" || modelMode === "corrupt") return res.end(slice);
    // Slow enough for the progress bar to show; "cut" drops the connection a bit past half.
    const stop = modelMode === "cut" ? 1_300_000 : slice.length;
    for (let off = 0; off < stop && !res.destroyed; off += 64 * 1024) {
      res.write(slice.subarray(off, Math.min(off + 64 * 1024, stop)));
      await sleep(100);
    }
    if (modelMode === "cut") res.destroy();
    else res.end();
  });
  await new Promise<void>((r) => models!.listen(0, "127.0.0.1", r));
  const modelsAddr = models.address();
  const MODELS = `http://127.0.0.1:${typeof modelsAddr === "object" && modelsAddr ? modelsAddr.port : 0}`;
  const freshPort = await new Promise<number>((resolve) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });
  const FRESH = `http://127.0.0.1:${freshPort}`;
  const freshDir = join(runDir, "fresh");
  await mkdir(join(freshDir, "home"), { recursive: true });
  await mkdir(join(freshDir, "fake-home"), { recursive: true });
  // A release app gets lib.sh's launchd-like environment: nothing inherited, PATH of its own bin and the
  // system folders. The checkout's daemon inherits this shell's environment, as launch.sh gives it.
  const freshEnv: NodeJS.ProcessEnv = {
    ...(RES ? { USER: process.env.USER, TMPDIR: process.env.TMPDIR ?? "/tmp" } : process.env),
    HOME: join(freshDir, "fake-home"),
    TAPE_HOME: join(freshDir, "home"),
    TAPE_PORT: String(freshPort),
    TAPE_URL: `http://localhost:${freshPort}`,
    TAPE_WHISPER_MODEL_URL: `${MODELS}/model.bin`,
    TAPE_WHISPER_MODEL_SHA256: sha(MODEL),
    TAPE_VAD_MODEL_URL: `${MODELS}/vad.bin`,
    TAPE_VAD_MODEL_SHA256: sha(VAD),
    PATH: RES ? `${HELPERS}:/usr/bin:/bin:/usr/sbin:/sbin` : `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}`,
  };
  delete freshEnv.TAPE_WHISPER_MODEL;
  delete freshEnv.TAPE_VAD_MODEL;
  const freshLog = (await import("node:fs")).createWriteStream(join(freshDir, "daemon.log"));
  // The same daemon the run proves: the release app's bundled Node and daemon/main.mjs in the sandbox that
  // hides Homebrew (so the waiting transcript is made by the bundled whisper-cli), or the checkout's.
  const startFresh = async () => {
    fresh = RES
      ? spawn("/usr/bin/sandbox-exec", ["-f", SANDBOX, join(HELPERS, "node"), join(RES, "daemon", "main.mjs")], {
          cwd: RES,
          env: freshEnv,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(process.execPath, [join(REPO, "apps", "daemon", "src", "daemon", "main.ts")], {
          env: freshEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
    fresh.stdout!.pipe(freshLog, { end: false });
    fresh.stderr!.pipe(freshLog, { end: false });
    for (let end = Date.now() + 10_000; Date.now() < end; await sleep(100)) {
      if (
        await fetch(`${FRESH}/api/health`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
    }
  };
  await startFresh();
  const freshModelFile = join(freshDir, "home", "models", "ggml-large-v3-turbo.bin");

  // A recording before the model exists: it works, its transcript waits.
  const early = await api<{
    id: string;
    videoPath: string;
    startedAtMs: number;
  }>(
    "/api/recordings",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
    FRESH,
  );
  await copyFile(join(media, "video.mp4"), early.videoPath);
  await api(
    `/api/recordings/${early.id}/stop`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
    FRESH,
  );
  let earlyMeta: Record<string, any> = {};
  for (let end = Date.now() + 60_000; Date.now() < end; await sleep(500)) {
    earlyMeta = await api(`/api/recordings/${early.id}`, undefined, FRESH);
    if (earlyMeta.status === "ready" || earlyMeta.status === "failed") break;
  }
  check(
    speech
      ? "without the model a recording still becomes ready; its transcript waits"
      : "without the model a recording still becomes ready",
    earlyMeta.status === "ready" && (!speech || earlyMeta.transcript?.status === "waiting"),
    JSON.stringify({
      status: earlyMeta.status,
      transcript: earlyMeta.transcript,
    }),
  );

  // The first-run screens must hold still too: the library's setup banner and the setup steps, with no model
  // and no extension connected to this daemon, both wait on /api/setup.
  for (const [name, path, ready] of [
    ["library on a fresh Mac (setup banner)", "/", `a[href="/r/${early.id}"]`],
    ["setup on a fresh Mac (nothing done)", "/setup", "[data-model='whisper']"],
  ] as const) {
    for (const width of [1440, 390]) await clsCheck(`${name} at ${width}px`, path, ready, 0.01, `http://localhost:${freshPort}`, width);
  }

  const setup = await context.newPage();
  await setup.setViewportSize({ width: 1100, height: 1000 });
  await setup.goto(`http://localhost:${freshPort}/`);
  const banner = await setup
    .getByTestId("setup-banner")
    .waitFor({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  check("library on a fresh Mac links to setup because transcripts wait for the model", banner);
  // A second tab keeps the library open through the download; its banner has no poll, only the stream.
  const bannerTab = await context.newPage();
  await bannerTab.goto(`http://localhost:${freshPort}/`);
  await bannerTab.getByTestId("setup-banner").waitFor({ timeout: 10_000 });
  let setupStreams = 0;
  setup.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/stream") setupStreams++;
  });
  await setup.goto(`http://localhost:${freshPort}/setup`);
  const whisperRow = setup.locator("[data-model='whisper']");
  await whisperRow.waitFor({ timeout: 10_000 });
  await setup.waitForTimeout(1000);
  check("setup page opens one /api/stream connection", setupStreams === 1, `${setupStreams} stream requests`);
  await setup.screenshot({
    path: join(EVIDENCE, "ui", "setup-first-run.png"),
    fullPage: true,
  });
  const folder = (await setup.getByTestId("extension-folder").textContent())?.trim();
  check(
    "setup: model missing, extension step shows the folder to load unpacked (copied there by the daemon)",
    (await whisperRow.getAttribute("data-status")) === "missing" &&
      folder === join(freshDir, "home", "extension") &&
      existsSync(join(folder!, "manifest.json")),
    JSON.stringify({
      status: await whisperRow.getAttribute("data-status"),
      folder,
    }),
  );

  // A download whose bytes do not match the pinned SHA-256 is refused and deleted.
  await setup.getByRole("button", { name: /^Download/ }).click();
  await setup.locator("[data-model='whisper'][data-status='failed']").waitFor({ timeout: 20_000 });
  const mismatch = (await whisperRow.textContent()) ?? "";
  check(
    "setup: a corrupt download fails the SHA-256 check and leaves no file",
    /checksum mismatch/.test(mismatch) && !existsSync(freshModelFile) && !existsSync(`${freshModelFile}.part`),
    mismatch,
  );

  // Progress, then the connection drops: the partial file stays for a resume.
  modelMode = "cut";
  await setup.getByRole("button", { name: /^Download/ }).click();
  await setup.locator("[data-model='whisper'][data-status='downloading'] [data-slot='progress']").waitFor({ timeout: 10_000 });
  const progressText = (await whisperRow.textContent()) ?? "";
  await setup.screenshot({
    path: join(EVIDENCE, "ui", "setup-downloading.png"),
    fullPage: true,
  });
  check("setup: the download shows live progress (bytes of total, progress bar)", /of 2\.1 MB/.test(progressText), progressText);
  await setup.locator("[data-model='whisper'][data-status='failed']").waitFor({ timeout: 20_000 });
  const partial = existsSync(`${freshModelFile}.part`) ? (await stat(`${freshModelFile}.part`)).size : 0;
  await setup.screenshot({
    path: join(EVIDENCE, "ui", "setup-interrupted.png"),
    fullPage: true,
  });
  check(
    "setup: an interrupted download keeps the partial file and offers Resume",
    partial > 0 && partial < MODEL.length && (await setup.getByRole("button", { name: /^Resume download/ }).count()) === 1,
    `${partial} bytes; ${await whisperRow.textContent()}`,
  );

  modelMode = "ok";
  await setup.getByRole("button", { name: /^Resume download/ }).click();
  await setup.locator("[data-model='whisper'][data-status='present']").waitFor({ timeout: 30_000 });
  const finalSha = existsSync(freshModelFile) ? sha(await readFile(freshModelFile)) : "";
  check(
    "setup: Resume continues with a Range request from the partial file and verifies the SHA-256",
    modelRanges.at(-1) === `bytes=${partial}-` && finalSha === sha(MODEL) && !existsSync(`${freshModelFile}.part`),
    JSON.stringify({
      ranges: modelRanges,
      finalShaOk: finalSha === sha(MODEL),
    }),
  );
  const report = await api<{ models: { id: string; status: string }[] }>("/api/setup", undefined, FRESH);
  check(
    "GET /api/setup reports both models present after the download",
    report.models.every((m) => m.status === "present"),
    JSON.stringify(report.models),
  );
  await setup
    .locator("[data-testid='setup-model'][data-done='true']")
    .waitFor({ timeout: 5_000 })
    .catch(() => {});
  await setup.screenshot({
    path: join(EVIDENCE, "ui", "setup-model-done.png"),
    fullPage: true,
  });
  if (speech) {
    // The fixture is not a real whisper model, so the retried transcript fails; what counts is that it stopped waiting.
    for (let end = Date.now() + 60_000; Date.now() < end; await sleep(500)) {
      earlyMeta = await api(`/api/recordings/${early.id}`, undefined, FRESH);
      if (earlyMeta.transcript?.status !== "waiting" && earlyMeta.status === "ready") break;
    }
    check(
      "the waiting transcript is retried once the model is downloaded",
      earlyMeta.transcript?.status !== "waiting" && earlyMeta.transcript?.status !== "pending",
      JSON.stringify(earlyMeta.transcript),
    );
  }
  await setup.close();
  const bannerGone = await bannerTab
    .getByTestId("setup-banner")
    .waitFor({ state: "detached", timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );
  check("an open library drops the setup banner once the model is downloaded, without a reload", bannerGone);

  // 11b. The daemon restarts (an update, a crash) while the library is open. Its EventSource reconnects by itself;
  //      what changed meanwhile never came down the stream, so the page must refetch on reconnect. The change is
  //      written to meta.json while no daemon runs, which is the one way to be sure no event carries it.
  const restartTab = bannerTab;
  const restartCard = restartTab.locator(`a[href="/r/${early.id}"]`);
  await restartCard.waitFor({ timeout: 10_000 });
  const restartLoads: string[] = [];
  restartTab.on("framenavigated", (f) => {
    if (f === restartTab.mainFrame()) restartLoads.push(f.url());
  });
  const exited = new Promise((r) => fresh!.once("exit", r));
  fresh!.kill("SIGTERM");
  await exited;
  const earlyMetaPath = join(freshDir, "home", "recordings", early.id, "meta.json");
  const restartTitle = `Changed while the daemon was down ${early.id}`;
  await writeFile(
    earlyMetaPath,
    JSON.stringify(
      {
        ...JSON.parse(await readFile(earlyMetaPath, "utf8")),
        title: restartTitle,
      },
      null,
      2,
    ),
  );
  await sleep(1500);
  await startFresh();
  const caughtUp = await restartCard
    .filter({ hasText: restartTitle })
    .waitFor({ timeout: 15_000 })
    .then(
      () => true,
      () => false,
    );
  check(
    "after a daemon restart the open library reconnects and shows what changed meanwhile, without a reload",
    caughtUp && restartLoads.length === 0,
    JSON.stringify({
      loads: restartLoads,
      card: await restartCard.textContent().catch(() => null),
    }),
  );
  // And the reconnected stream carries live updates again.
  const afterRestart = `Renamed after the restart ${early.id}`;
  await api(
    `/api/recordings/${early.id}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: afterRestart }),
    },
    FRESH,
  );
  const liveAfterRestart = await restartCard
    .filter({ hasText: afterRestart })
    .waitFor({ timeout: 5000 })
    .then(
      () => true,
      () => false,
    );
  check(
    "after the restart the stream carries renames to the open library again",
    liveAfterRestart,
    await restartCard.textContent().catch(() => null),
  );
  await restartTab.screenshot({
    path: join(EVIDENCE, "ui", "library-after-restart.png"),
  });
  await restartTab.close();

  // 12. Permissions as the Tape window reports them. The page talks to a stand-in for the Swift bridge;
  //     the real TCC prompts and System Settings panes are a human step.
  const perms = await context.newPage();
  await perms.setViewportSize({ width: 1100, height: 1000 });
  await perms.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const calls: unknown[] = [];
    let state = { microphone: "notDetermined", screen: "denied" };
    w.__nativeCalls = calls;
    w.tapeNative = Object.freeze({ version: "journey" });
    w.webkit = {
      messageHandlers: {
        tape: { postMessage: (m: unknown) => calls.push(m) },
        tapeQuery: {
          postMessage: async (q: { type: string; permission?: string }) => {
            calls.push(q);
            if (q.type === "requestPermission" && q.permission === "microphone") state = { ...state, microphone: "granted" };
            if (q.type === "diagnostics") return "Tape diagnostics from the app stand-in";
            return q.type === "permissions" || q.type === "requestPermission" ? state : null;
          },
        },
      },
    };
  });
  await perms.goto(`http://localhost:${PORT}/doctor`);
  const mic = perms.locator("[data-permission='microphone']");
  await mic.waitFor({ timeout: 10_000 });
  await perms
    .locator("[data-testid='setup-extension'][data-done='true']")
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  const before = {
    mic: await mic.getAttribute("data-state"),
    screen: await perms.locator("[data-permission='screen']").getAttribute("data-state"),
    relaunch: await perms.getByRole("button", { name: "Quit and reopen Tape" }).count(),
  };
  await perms.screenshot({
    path: join(EVIDENCE, "ui", "doctor-permissions-missing.png"),
    fullPage: true,
  });
  await mic.getByRole("button", { name: "Allow" }).click();
  await perms
    .locator("[data-permission='microphone'][data-state='granted']")
    .waitFor({ timeout: 5_000 })
    .catch(() => {});
  await perms.locator("[data-permission='screen']").getByRole("button").click();
  await perms
    .getByRole("button", { name: "Copy path" })
    .click()
    .catch(() => {});
  const calls = (
    (await perms.evaluate(() => (window as unknown as { __nativeCalls: unknown[] }).__nativeCalls)) as Record<string, unknown>[]
  ).filter((c) => c.type !== "titlebar");
  check(
    "doctor in the window: permissions from the app, Allow asks the app, screen recording offers Quit and reopen",
    before.mic === "notDetermined" &&
      before.screen === "denied" &&
      before.relaunch === 1 &&
      (await mic.getAttribute("data-state")) === "granted" &&
      calls.some((c) => c.type === "requestPermission" && c.permission === "microphone") &&
      calls.some((c) => c.type === "requestPermission" && c.permission === "screen"),
    JSON.stringify({ before, calls }),
  );
  // Copy diagnostics in the window copies what the app builds (the menu item's text) through the app's pasteboard.
  await perms
    .getByTestId("copy-diagnostics")
    .click({ timeout: 5_000 })
    .catch(() => {});
  await sleep(500);
  const diagCalls = (
    (await perms.evaluate(() => (window as unknown as { __nativeCalls: unknown[] }).__nativeCalls)) as Record<string, unknown>[]
  ).filter((c) => c.type === "diagnostics" || (c.type === "copy" && String(c.text).startsWith("Tape diagnostics")));
  check(
    "doctor in the window: Copy diagnostics asks the app for the block and copies it through the app",
    diagCalls.some((c) => c.type === "diagnostics") &&
      diagCalls.some((c) => c.type === "copy" && c.text === "Tape diagnostics from the app stand-in"),
    JSON.stringify(diagCalls),
  );
  await perms.close();

  // 13. The doctor in a browser, against the run's daemon: the extension is connected and the model is in use.
  //     Step 4 reuses Connect agent: Add writes Claude Desktop's config, inside the run's fake HOME.
  const doctor = await context.newPage();
  await doctor.setViewportSize({ width: 1100, height: 1100 });
  await doctor.goto(`http://localhost:${PORT}/doctor`);
  await doctor.getByTestId("setup-environment").waitFor({ timeout: 10_000 });
  await doctor
    .locator("[data-testid='setup-extension'][data-done='true']")
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  const env1 = (await doctor.getByTestId("setup-environment").textContent()) ?? "";
  check(
    "doctor: model and extension done, environment lists the daemon, data folder and tools",
    (await doctor.getByTestId("setup-model").getAttribute("data-done")) === "true" &&
      (await doctor.getByTestId("setup-extension").getAttribute("data-done")) === "true" &&
      env1.includes(`localhost:${PORT}`) &&
      env1.includes("ffmpeg/"),
    env1,
  );
  // Local AI titles sit under the steps as optional, with the engine in use, and open the library's dialog.
  const titlesSection = doctor.getByTestId("setup-titles");
  const titlesShown = await titlesSection.waitFor({ timeout: 10_000 }).then(
    () => true,
    () => false,
  );
  const titlesText = titlesShown ? ((await titlesSection.textContent()) ?? "") : "";
  let titlesDialogFromDoctor = false;
  if (titlesShown) {
    await titlesSection.getByRole("button", { name: /local AI titles|Title settings/i }).click();
    const dialog = doctor.getByRole("dialog", { name: "Local AI titles" });
    titlesDialogFromDoctor = await dialog
      .getByText(/public weights only/i)
      .waitFor({ timeout: 5_000 })
      .then(
        () => true,
        () => false,
      );
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})))).catch(() => {});
    await doctor.screenshot({ path: join(EVIDENCE, "ui", "doctor-titles.png") });
    await dialog.getByRole("button", { name: "Done" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});
  }
  check(
    "doctor: optional Local AI titles section shows the engine and opens the titles dialog",
    titlesShown &&
      /Optional/.test(titlesText) &&
      /Apple FoundationModels|Local Ollama|Basic fallback/.test(titlesText) &&
      titlesDialogFromDoctor,
    titlesText.slice(0, 200),
  );
  if (RES) {
    // The release daemon finds the bundled tools first (#16), with Homebrew hidden by the sandbox.
    const report = await api<{
      tools: { name: string; path: string | null }[];
    }>("/api/setup");
    check(
      "doctor on a release app: ffmpeg, ffprobe and whisper-cli are found in the bundle's Contents/Helpers",
      report.tools.length === 3 && report.tools.every((t) => t.path?.endsWith(`/Contents/Helpers/${t.name}`)),
      JSON.stringify(report.tools),
    );
  }
  await doctor.getByRole("button", { name: "Connect agent…" }).click();
  await doctor.getByRole("tab", { name: /Claude Desktop/ }).click();
  await doctor.getByRole("button", { name: "Add to Claude Desktop" }).click();
  await doctor.getByText("Tape is connected to Claude Desktop.").waitFor({ timeout: 10_000 });
  await doctor.getByRole("button", { name: "Done" }).click();
  await doctor
    .locator("[data-testid='setup-agent'][data-done='true']")
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  const desktopConfig = join(runDir, "fake-home", "Library", "Application Support", "Claude", "claude_desktop_config.json");
  const desktopTape = existsSync(desktopConfig)
    ? (
        JSON.parse(await readFile(desktopConfig, "utf8")) as {
          mcpServers?: { tape?: { command: string; args: string[] } };
        }
      ).mcpServers?.tape
    : undefined;
  check(
    "doctor step 4: Connect agent… → Add registers the stable launcher (in the run's fake HOME) and the step turns done",
    (await doctor.getByTestId("setup-agent").getAttribute("data-done")) === "true" &&
      desktopTape?.command === "/bin/sh" &&
      JSON.stringify(desktopTape.args) === JSON.stringify([LAUNCHER]),
    `${await doctor.getByTestId("setup-agent").textContent()} ${JSON.stringify(desktopTape)}`,
  );
  await doctor.screenshot({
    path: join(EVIDENCE, "ui", "doctor.png"),
    fullPage: true,
  });

  // 14. Copy diagnostics in a browser: the daemon's block with the tail of ~/Library/Logs/Tape/daemon.log, read
  //     under the run's fake HOME. The log is hostile: the home path, another user's, a bearer token, a password.
  const fakeHome = join(runDir, "fake-home");
  const logDir = join(fakeHome, "Library", "Logs", "Tape");
  await mkdir(logDir, { recursive: true });
  await writeFile(
    join(logDir, "daemon.log"),
    [
      `[tape] listening on http://localhost:47823  (data: "${fakeHome}/Library/Application Support/Tape/recordings")`,
      "[tape] error GET /api/x: Authorization: Bearer journeysecrettoken123",
      "[tape] model download: https://user:journeypass@example.com/m.bin?token=journeyquery failed in /Users/journeyuser/x",
      "[tape] journey log tail marker",
      "",
    ].join("\n"),
  );
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: `http://localhost:${PORT}`,
  });
  await doctor.evaluate(() => navigator.clipboard.writeText(""));
  await doctor
    .getByTestId("copy-diagnostics")
    .click({ timeout: 5_000 })
    .catch(() => {});
  await doctor
    .getByText("Diagnostics copied")
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  const copied = await doctor.evaluate(() => navigator.clipboard.readText());
  await writeFile(join(EVIDENCE, "diagnostics.txt"), copied);
  await doctor.screenshot({
    path: join(EVIDENCE, "ui", "doctor-diagnostics-copied.png"),
  });
  const extVersion = JSON.parse(await readFile(join(ext, "manifest.json"), "utf8")).version as string;
  const wants = [
    "Tape diagnostics, ",
    "App: not checked (copied from a browser",
    `Daemon: http://localhost:${PORT}, Node `,
    `(Tape extension ${extVersion}, build `,
    "Models: whisper present",
    "Tools: ffmpeg ",
    "GET /api/health",
    '"ok": true',
    "Last lines of ~/Library/Logs/Tape/daemon.log",
    '(data: "~/Library/Application Support/Tape/recordings")',
    "[tape] journey log tail marker",
    "failed in /Users/<user>/<path>",
  ];
  const leaks = [fakeHome, "journeysecrettoken123", "journeypass", "journeyquery", "journeyuser"];
  check(
    "doctor in a browser: Copy diagnostics copies versions, health, the setup checks and the log's tail, with tokens and home paths redacted",
    wants.every((w) => copied.includes(w)) && !leaks.some((l) => copied.includes(l)),
    JSON.stringify({
      missing: wants.filter((w) => !copied.includes(w)),
      leaked: leaks.filter((l) => copied.includes(l)),
    }),
  );
  await doctor.close();

  // 14. Chrome Web Store wiring: when TAPE_CHROME_WEB_STORE_ID is set, the daemon accepts that
  //     extension ID on /ext, /api/setup returns the store URL, and /setup renders the install button.
  const storePort = await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      const p = typeof a === "object" && a ? a.port : 0;
      srv.close(() => resolvePort(p));
    });
  });
  const STORE_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const STORE_URL = `https://chromewebstore.google.com/detail/tape-capture/${STORE_ID}`;
  const storeDir = join(runDir, "store-mode");
  await mkdir(join(storeDir, "home"), { recursive: true });
  await mkdir(join(storeDir, "fake-home"), { recursive: true });
  const storeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(storeDir, "fake-home"),
    TAPE_HOME: join(storeDir, "home"),
    TAPE_PORT: String(storePort),
    TAPE_URL: `http://localhost:${storePort}`,
    TAPE_CHROME_WEB_STORE_ID: STORE_ID,
    PATH: RES ? `${HELPERS}:/usr/bin:/bin:/usr/sbin:/sbin` : `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}`,
  };
  const storeLog = (await import("node:fs")).createWriteStream(join(storeDir, "daemon.log"));
  storeDaemonProc = RES
    ? spawn("/usr/bin/sandbox-exec", ["-f", SANDBOX, join(HELPERS, "node"), join(RES, "daemon", "main.mjs")], {
        cwd: RES,
        env: storeEnv,
        stdio: ["ignore", "pipe", "pipe"],
      })
    : spawn(process.execPath, [join(REPO, "apps", "daemon", "src", "daemon", "main.ts")], {
        env: storeEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
  storeDaemonProc.stdout!.pipe(storeLog);
  storeDaemonProc.stderr!.pipe(storeLog);
  for (let end = Date.now() + 10_000; Date.now() < end; await sleep(100)) {
    if (
      await fetch(`http://127.0.0.1:${storePort}/api/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
  }
  const storeSetup = await api<{ extension: { storeUrl: string | null } }>("/api/setup", undefined, `http://127.0.0.1:${storePort}`);
  const storeExtStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
    const req = request({
      host: "127.0.0.1",
      port: storePort,
      path: "/ext",
      headers: {
        host: `127.0.0.1:${storePort}`,
        origin: `chrome-extension://${STORE_ID}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    req.on("upgrade", (res, socket) => (socket.destroy(), resolveStatus(res.statusCode!)));
    req.on("response", (res) => (res.resume(), resolveStatus(res.statusCode!)));
    req.on("error", rejectStatus);
    req.end();
  });
  const storePage = await context.newPage();
  await storePage.setViewportSize({ width: 1100, height: 1000 });
  await storePage.goto(`http://localhost:${storePort}/setup`);
  const storeLink = storePage.getByTestId("extension-store-link");
  await storeLink.waitFor({ timeout: 10_000 });
  const storeHref = await storeLink.getAttribute("href");
  const hasCopyLink = (await storePage.getByRole("button", { name: "Copy link" }).count()) === 1;
  const hasFallbackSummary = (await storePage.locator("summary", { hasText: /Load unpacked/ }).count()) === 1;
  await storePage.screenshot({
    path: join(EVIDENCE, "ui", "setup-store-link.png"),
    fullPage: true,
  });
  await storePage.close();
  check(
    "setup with Chrome Web Store ID: /ext accepts it, /api/setup exposes storeUrl, and /setup renders the store install link + fallback",
    storeExtStatus === 101 && storeSetup.extension.storeUrl === STORE_URL && storeHref === STORE_URL && hasCopyLink && hasFallbackSummary,
    JSON.stringify({
      storeExtStatus,
      apiStoreUrl: storeSetup.extension.storeUrl,
      storeHref,
      hasCopyLink,
      hasFallbackSummary,
    }),
  );

  // 14b. Data retention (#58). A library an older Tape left behind: copies of this run's recording, one made 30 days
  //     ago and one today, and no settings.json. Age only comes from time passing, so the copies' createdAt is set
  //     back; the rest is the product's own path: the daemon starting, the library's notice, Settings, Save, and
  //     an agent listing recordings. Under a TAPE_HOME the Trash is a `<id>.deleted-<ms>` folder next to it.
  const RET_DAY = 86_400_000;
  const retDir = join(runDir, "retention");
  const retHome = join(retDir, "home");
  const retRecordings = join(retHome, "recordings");
  await mkdir(retRecordings, { recursive: true });
  await mkdir(join(retDir, "fake-home"), { recursive: true });
  const seed = async (id: string, daysAgo: number) => {
    const to = join(retRecordings, id);
    await cp(dir, to, { recursive: true });
    const m = JSON.parse(await readFile(join(to, "meta.json"), "utf8"));
    const createdAt = new Date(Date.now() - daysAgo * RET_DAY).toISOString();
    await writeFile(join(to, "meta.json"), JSON.stringify({ ...m, id, createdAt, title: `${daysAgo} days old` }, null, 2));
  };
  const retPort = await new Promise<number>((resolvePort) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolvePort(typeof a === "object" && a ? a.port : 0));
    });
  });
  const RET = `http://127.0.0.1:${retPort}`;
  const RET_UI = `http://localhost:${retPort}`;
  const retEnv: NodeJS.ProcessEnv = {
    ...(RES ? { USER: process.env.USER, TMPDIR: process.env.TMPDIR ?? "/tmp" } : process.env),
    HOME: join(retDir, "fake-home"),
    TAPE_HOME: retHome,
    TAPE_PORT: String(retPort),
    TAPE_URL: `http://localhost:${retPort}`,
    PATH: RES ? `${HELPERS}:/usr/bin:/bin:/usr/sbin:/sbin` : `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}`,
  };
  const retAnswers = (base: string) =>
    fetch(`${base}/api/health`).then(
      (r) => r.ok,
      () => false,
    );
  let retStarts = 0;
  const startRetention = async () => {
    const log = (await import("node:fs")).createWriteStream(join(retDir, `daemon-${++retStarts}.log`));
    retentionProc = RES
      ? spawn("/usr/bin/sandbox-exec", ["-f", SANDBOX, join(HELPERS, "node"), join(RES, "daemon", "main.mjs")], {
          cwd: RES,
          env: retEnv,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(process.execPath, [join(REPO, "apps", "daemon", "src", "daemon", "main.ts")], {
          env: retEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
    retentionProc.stdout!.pipe(log);
    retentionProc.stderr!.pipe(log);
    for (let end = Date.now() + 10_000; !(await retAnswers(RET)) && Date.now() < end; await sleep(100));
    await sleep(1500); // the start pass runs right after the daemon listens
  };
  const stopRetention = async () => {
    retentionProc?.kill("SIGTERM");
    for (let end = Date.now() + 15_000; (await retAnswers(RET)) && Date.now() < end; await sleep(200));
    retentionProc?.kill("SIGKILL");
    retentionProc = undefined;
  };
  const retIds = () => readdir(retRecordings).then((n) => n.filter((x) => /^[a-z0-9]{6,32}$/.test(x)).sort());
  const retTrashed = (id: string) => readdir(retRecordings).then((n) => n.some((x) => x.startsWith(`${id}.deleted-`)));
  const retSettings = () =>
    readFile(join(retHome, "settings.json"), "utf8").then(
      (t) => JSON.parse(t) as Record<string, unknown>,
      () => null,
    );
  const waitFor = async (cond: () => Promise<boolean>, ms = 10_000) => {
    for (let end = Date.now() + ms; !(await cond()) && Date.now() < end; await sleep(200));
    return cond();
  };

  await seed("retold30", 30);
  await seed("retnew00", 0);
  await startRetention();
  const upgraded = await retSettings();
  const graceDays = upgraded?.retentionStartsAt ? (Date.parse(String(upgraded.retentionStartsAt)) - Date.now()) / RET_DAY : 0;
  check(
    "retention: an upgraded library is not cleaned on its first start; settings.json holds 2 weeks and 7 days' grace",
    JSON.stringify(await retIds()) === JSON.stringify(["retnew00", "retold30"]) &&
      upgraded?.retentionDays === 14 &&
      graceDays > 6.9 &&
      graceDays <= 7,
    JSON.stringify({ ids: await retIds(), settings: upgraded }),
  );

  const retPage = await context.newPage();
  await retPage.setViewportSize({ width: 1280, height: 900 });
  await retPage.goto(`http://localhost:${retPort}/`);
  const notice = retPage.getByTestId("retention-notice");
  const noticeShown = await notice.waitFor({ timeout: 10_000 }).then(
    () => true,
    () => false,
  );
  const noticeText = noticeShown ? ((await notice.textContent()) ?? "") : "";
  await retPage.screenshot({ path: join(EVIDENCE, "ui", "retention-notice.png") });
  // The date follows the browser's locale ("December 13", "13 grudnia"): match the day of the grace period's end.
  const graceDay = upgraded?.retentionStartsAt ? new Date(String(upgraded.retentionStartsAt)).getDate() : -1;
  check(
    "retention: the library shows the upgrade notice with how many recordings go to the Trash and when, linking to Settings",
    /Tape now clears recordings after 2 weeks/.test(noticeText) &&
      new RegExp(`1 recording will be moved to the Trash on [^.]*\\b${graceDay}\\b`).test(noticeText) &&
      (await notice.getByRole("link", { name: "Change this in Settings" }).count()) === 1,
    noticeText,
  );

  // The notice and Settings hold still while /api/settings and /api/recordings answer (the #25 rule).
  for (const width of [1440, 390]) {
    await clsCheck(`retention: library with the notice at ${width}px`, "/", "a[href='/r/retnew00']", 0.01, RET_UI, width);
    await clsCheck(`retention: settings /settings at ${width}px`, "/settings", "[data-testid='retention-preview']", 0.01, RET_UI, width);
  }

  // A recording running while retention passes: started the way the app starts one, then dated back 30 days on disk.
  const active = await api<{ id: string; dir: string }>(
    "/api/recordings",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ captureScope: "activeTab" }) },
    RET,
  );
  const activeMeta = JSON.parse(await readFile(join(active.dir, "meta.json"), "utf8"));
  await writeFile(
    join(active.dir, "meta.json"),
    JSON.stringify({ ...activeMeta, createdAt: new Date(Date.now() - 30 * RET_DAY).toISOString() }, null, 2),
  );

  // A second window with the library open: Save in Settings must take the moved recording's card out of it live,
  // over the daemon stream, without a reload.
  const openLibrary = await context.newPage();
  await openLibrary.setViewportSize({ width: 1280, height: 900 });
  await openLibrary.goto(`${RET_UI}/`);
  const openLibraryHadIt = await openLibrary
    .locator("a[href='/r/retold30']")
    .waitFor({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    );

  if (noticeShown) await notice.getByRole("link", { name: "Change this in Settings" }).click();
  else await retPage.goto(`http://localhost:${retPort}/settings`);
  const retention = retPage.getByTestId("settings-retention");
  await retention.waitFor({ timeout: 10_000 }).catch(() => {});
  await retPage
    .locator("[data-retention='14'] input:checked")
    .waitFor({ timeout: 5_000 })
    .catch(() => {});
  const defaultChecked = (await retPage.locator("[data-retention='14'] input:checked").count()) === 1;
  await retPage
    .locator("[data-retention='7']")
    .click({ timeout: 5_000 })
    .catch(() => {});
  const preview =
    (await retPage
      .getByTestId("retention-preview")
      .textContent({ timeout: 5_000 })
      .catch(() => "")) ?? "";
  await retPage.screenshot({ path: join(EVIDENCE, "ui", "settings-retention.png"), fullPage: true });
  await retPage
    .getByRole("button", { name: "Save" })
    .click({ timeout: 5_000 })
    .catch(() => {});
  const movedOnSave = await waitFor(async () => (await retTrashed("retold30")) && !(await retIds()).includes("retold30"));
  const listedAfterSave = await api<{ id: string }[]>("/api/recordings", undefined, RET).catch(() => []);
  check(
    "retention: Settings (reached from the notice) shows 2 weeks; choosing 1 week previews the move and Save moves the 30-day-old recording to the Trash",
    retPage.url().endsWith("/settings") &&
      defaultChecked &&
      preview.includes("Saving moves 1 recording older than 1 week to the Trash now.") &&
      movedOnSave &&
      JSON.stringify(listedAfterSave.map((r) => r.id).filter((id) => id !== active.id)) === JSON.stringify(["retnew00"]) &&
      JSON.stringify(await retSettings()) === JSON.stringify({ retentionDays: 7 }),
    JSON.stringify({
      url: retPage.url(),
      defaultChecked,
      preview,
      movedOnSave,
      listed: listedAfterSave.map((r) => r.id),
      settings: await retSettings(),
    }),
  );

  check(
    "retention: a recording that is still recording (30 days old on disk) is never moved",
    (await retIds()).includes(active.id) &&
      !(await retTrashed(active.id)) &&
      listedAfterSave.some((r) => r.id === active.id && (r as { status?: string }).status === "recording"),
    JSON.stringify({ active: active.id, ids: await retIds(), listed: listedAfterSave }),
  );

  const droppedLive = await openLibrary
    .locator("a[href='/r/retold30']")
    .waitFor({ state: "detached", timeout: 5_000 })
    .then(
      () => true,
      () => false,
    );
  const openLibraryAfter = {
    hadIt: openLibraryHadIt,
    droppedLive,
    kept: await openLibrary.locator("a[href='/r/retnew00']").count(),
    url: openLibrary.url(),
  };
  await openLibrary.screenshot({ path: join(EVIDENCE, "ui", "retention-open-library-after-save.png") });
  await openLibrary.close();
  check(
    "retention: a library already open in another window drops the moved recording's card live, over the stream",
    openLibraryAfter.hadIt && openLibraryAfter.droppedLive && openLibraryAfter.kept === 1,
    JSON.stringify(openLibraryAfter),
  );

  // The app stops and discards the running recording, so the rest of the journey sees only the seeded ones.
  await api(
    `/api/recordings/${active.id}/stop`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ discard: true }) },
    RET,
  );

  // Back in the library through the header: the recording is gone and so is the notice.
  await retPage
    .getByRole("link", { name: "Tape, all recordings" })
    .click({ timeout: 5_000 })
    .catch(() => {});
  await retPage
    .locator("a[href='/r/retnew00']")
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  const libraryAfter = {
    kept: await retPage.locator("a[href='/r/retnew00']").count(),
    gone: await retPage.locator("a[href='/r/retold30']").count(),
    notice: await retPage.getByTestId("retention-notice").count(),
    settingsLink: await retPage.getByRole("link", { name: "Settings" }).count(),
  };
  await retPage.screenshot({ path: join(EVIDENCE, "ui", "retention-library-after.png") });
  check(
    "retention: the library no longer lists the moved recording, the notice is gone, and the header links to Settings",
    libraryAfter.kept === 1 && libraryAfter.gone === 0 && libraryAfter.notice === 0 && libraryAfter.settingsLink === 1,
    JSON.stringify(libraryAfter),
  );

  // An agent's list_recordings reads the library directly: the moved recording is not in it.
  const retMcp = new Client({ name: "verify-tape-retention", version: "1" });
  await retMcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(REPO, "apps", "daemon", "src", "mcp", "main.ts")],
      env: { TAPE_HOME: retHome, TAPE_PORT: String(retPort), TAPE_URL: `http://localhost:${retPort}` },
    }),
  );
  const retList = (
    (await retMcp.callTool({ name: "list_recordings", arguments: {} })) as { content: Array<{ type: string; text?: string }> }
  ).content
    .map((c) => c.text ?? "")
    .join("\n");
  await retMcp.close();
  await writeFile(join(EVIDENCE, "mcp", "list_recordings-retention.txt"), retList + "\n");
  check(
    "retention: MCP list_recordings no longer lists the moved recording",
    retList.includes("retnew00") && !retList.includes("retold30"),
    retList,
  );

  // On the next start, with 1 week chosen: a 10-day-old recording goes to the Trash without anyone opening Tape.
  await retPage.close();
  await stopRetention();
  await seed("retold10", 10);
  await startRetention();
  const movedOnStart = await waitFor(async () => (await retTrashed("retold10")) && !(await retIds()).includes("retold10"));
  check(
    "retention: on daemon start, a recording past the limit (10 days, 1 week chosen) goes to the Trash; today's stays",
    movedOnStart && JSON.stringify(await retIds()) === JSON.stringify(["retnew00"]),
    JSON.stringify({ movedOnStart, ids: await retIds() }),
  );

  // Never, chosen in Settings, keeps even a 400-day-old recording across a restart.
  const neverPage = await context.newPage();
  await neverPage.goto(`http://localhost:${retPort}/settings`);
  await neverPage
    .locator("[data-retention='never']")
    .click({ timeout: 10_000 })
    .catch(() => {});
  await neverPage
    .getByRole("button", { name: "Save" })
    .click({ timeout: 5_000 })
    .catch(() => {});
  const neverSaved = await waitFor(async () => (await retSettings())?.retentionDays === null);
  await neverPage.close();
  await stopRetention();
  await seed("retold400", 400);
  await startRetention();
  check(
    "retention: with Never saved in Settings, a 400-day-old recording survives a restart",
    neverSaved && JSON.stringify(await retIds()) === JSON.stringify(["retnew00", "retold400"]),
    JSON.stringify({ neverSaved, ids: await retIds(), settings: await retSettings() }),
  );
  await stopRetention();

  await writeFile(join(EVIDENCE, "recording-id.txt"), `${created.id}\n${created.ref}\n`);

  // 14. Against a release app: Connect Agent → Add, then the person moves Tape.app to another folder
  //     and opens it. The agent's registration must keep working without registering again.
  if (RES) {
    const install = await api<{ connection: string }>("/api/agents/cursor/install", { method: "POST" });
    const cursorFile = join(runDir, "fake-home", ".cursor", "mcp.json");
    const registered = await readFile(cursorFile, "utf8");
    const before = (
      JSON.parse(registered) as {
        mcpServers: { tape: { command: string; args: string[] } };
      }
    ).mcpServers.tape;
    check(
      "Connect agent → Add writes the launcher into the agent's config (Cursor, in the run's fake HOME)",
      install.connection === "connected" && before.command === "/bin/sh" && JSON.stringify(before.args) === JSON.stringify([LAUNCHER]),
      JSON.stringify({ install: install.connection, registered: before }),
    );

    const moved = execFileSync(join(import.meta.dirname, "move-app.sh"), [runDir], { encoding: "utf8" }).trim();
    const movedRes = join(moved, "Contents", "Resources");
    const cmd = execFileSync("ps", ["-o", "command=", "-p", (await readFile(join(runDir, "daemon.pid"), "utf8")).trim()], {
      encoding: "utf8",
    }).trim();
    check(
      "after moving Tape.app and starting it again, the daemon runs from the new folder and the launcher execs it",
      cmd === `${moved}/Contents/Helpers/node ${movedRes}/daemon/main.mjs` &&
        !existsSync(RES) &&
        (await launcherRunsSoon(bundledMcp(movedRes))) === bundledMcp(movedRes),
      JSON.stringify({
        cmd,
        oldGone: !existsSync(RES),
        launcher: await launcherRuns(),
      }),
    );
    const agents = await api<{ agents: { id: string; connection: string }[] }>("/api/agents");
    check(
      "the agent's registration is untouched and still shows as connected after the move",
      (await readFile(cursorFile, "utf8")) === registered && agents.agents.find((a) => a.id === "cursor")?.connection === "connected",
      JSON.stringify(agents.agents.find((a) => a.id === "cursor")),
    );

    // The agent spawns exactly what it has registered, with its own environment: no TAPE_* (the
    // launcher supplies this run's library), no checkout on PATH, Homebrew hidden (step 9's sandbox).
    const agent = new Client({ name: "verify-tape-moved", version: "1" });
    await agent.connect(
      new StdioClientTransport({
        command: "/usr/bin/sandbox-exec",
        args: ["-f", SANDBOX, before.command, ...before.args],
        env: { HOME: join(runDir, "fake-home"), PATH: "/usr/bin:/bin" },
      }),
    );
    const res = (await agent.callTool({
      name: "list_recordings",
      arguments: {},
    })) as { content: Array<{ type: string; text?: string }> };
    const text = res.content.map((c) => c.text ?? "").join("\n");
    await writeFile(join(EVIDENCE, "mcp", "list_recordings-after-move.txt"), text + "\n");
    await agent.close();
    check("the registered MCP command still works after the move: list_recordings has the recording", text.includes(created.id), text);
  }

  // 15. Last: how an updated app stops this daemon when it is of another version (Daemon.swift →
  //     replace). The app waits for the port only; the process exits once this browser's open
  //     connections close (cleanup.sh then reports "daemon already stopped").
  const bye = await fetch(`${BASE}/api/shutdown`, { method: "POST" });
  let answers = true;
  for (let end = Date.now() + 10_000; answers && Date.now() < end; await sleep(200))
    answers = await fetch(`${BASE}/api/health`).then(
      () => true,
      () => false,
    );
  check(
    "POST /api/shutdown stops the idle daemon: 202, then the port stops answering",
    bye.status === 202 && !answers,
    JSON.stringify({ status: bye.status, answers }),
  );
} catch (err) {
  check("journey ran without throwing", false, (err as Error).stack ?? err);
} finally {
  await context.close().catch(() => {});
  site.close();
  models?.close();
  fresh?.kill("SIGTERM");
  await watchBrowser?.close().catch(() => {});
  storeDaemonProc?.kill("SIGTERM");
  retentionProc?.kill("SIGTERM");
  const failed = checks.filter((c) => !c.ok);
  exitCode = failed.length ? 1 : 0;
  await writeFile(
    join(EVIDENCE, "summary.json"),
    JSON.stringify(
      {
        ok: exitCode === 0,
        port: PORT,
        tapeHome: env.TAPE_HOME,
        app: env.TAPE_VERIFY_APP || undefined,
        speech,
        checks,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed. Evidence: ${EVIDENCE}`);
}
process.exit(exitCode);
