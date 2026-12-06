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
import { execFileSync } from "node:child_process";
import { cp, copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import { EXTENSION_IDS } from "../../../../apps/daemon/src/daemon/server.ts";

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
const EVIDENCE = join(runDir, "evidence");
const FFMPEG = existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
const SPOKEN = "The save button failed. The server returned an error about a database timeout.";
// An English voice for English text. The system default follows the Mac's locale (e.g. Zosia on a
// Polish Mac), and whisper's auto-detect then picks the wrong language. TAPE_VERIFY_VOICE overrides.
const VOICE = process.env.TAPE_VERIFY_VOICE ?? "Samantha";

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, ok, detail: detail === undefined ? undefined : String(detail).slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  — ${String(detail).slice(0, 200)}`}`);
}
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
    const req = request({ host: "127.0.0.1", port: PORT, path, headers: { ...(path === "/ext" ? ws : {}), ...headers } });
    req.on("upgrade", (res, socket) => (socket.destroy(), resolve(res.statusCode!)));
    req.on("response", (res) => (res.resume(), resolve(res.statusCode!)));
    req.on("error", reject);
    req.end();
  });
}
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BASE + path, init);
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
await cp(join(REPO, "apps", "extension"), ext, { recursive: true });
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
      globalThis as unknown as { chrome: { developerPrivate: { updateProfileConfiguration(c: object): Promise<void> } } }
    ).chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }),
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
try {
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
    evilApi: await rawStatus("/api/recordings", { host: `evil.example:${PORT}` }),
    evilExt: await rawStatus("/ext", { host: `evil.example:${PORT}`, origin: `chrome-extension://${extId}` }),
    otherExt: await rawStatus("/ext", { host: `127.0.0.1:${PORT}`, origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" }),
    ownExt: await rawStatus("/ext", { host: `localhost:${PORT}`, origin: `chrome-extension://${extId}` }),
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
  await sleep(300);
  const created = await api<{ id: string; videoPath: string; startedAtMs: number; link: string }>("/api/recordings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ captureScope: "activeTab" }),
  });
  console.log(`recording ${created.id}  ${created.link}`);
  check(
    "POST /api/recordings returns a videoPath inside the isolated TAPE_HOME",
    created.videoPath.startsWith(env.TAPE_HOME!),
    created.videoPath,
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
  await page.screenshot({ path: join(EVIDENCE, "ui", "test-page-during-recording.png") });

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

  // 7. Processing (whisper can take a while on the first model load).
  let meta: Record<string, any> = {};
  for (let end = Date.now() + 5 * 60_000; Date.now() < end; await sleep(1000)) {
    meta = await api(`/api/recordings/${created.id}`);
    if (meta.status === "ready" || meta.status === "failed") break;
  }
  check("recording reaches status 'ready'", meta.status === "ready", JSON.stringify({ status: meta.status, error: meta.error }));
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

  // 9. An agent reads it over stdio MCP, isolated to this run's library.
  const mcp = new Client({ name: "verify-tape", version: "1" });
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(REPO, "apps", "daemon", "src", "mcp", "main.ts")],
      env: { TAPE_HOME: env.TAPE_HOME!, TAPE_PORT: String(PORT), TAPE_URL: `http://localhost:${PORT}` },
    }),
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
  const link = `http://localhost:${PORT}/r/${created.id}`;
  const list = await call("list_recordings", {});
  // Isolation: the MCP server lists exactly the recordings in this run's TAPE_HOME, linked on this run's port.
  const onDisk = (await readdir(join(env.TAPE_HOME!, "recordings"))).filter((n) => /^[a-z0-9]{6,32}$/.test(n)).sort();
  const listed = list.text
    .trim()
    .split("\n")
    .map((l) => l.split(/\s+/)[0]!)
    .sort();
  check(
    "MCP list_recordings = this run's TAPE_HOME, links on the run port",
    listed.includes(created.id) &&
      JSON.stringify(listed) === JSON.stringify(onDisk) &&
      list.text
        .trim()
        .split("\n")
        .every((l) => l.includes(`http://localhost:${PORT}/r/`)),
    list.text,
  );
  const overview = await call("get_recording", { recording: link });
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
  const net = await call("get_network", { recording: created.id, statusCode: ["5xx"] });
  check(
    "MCP get_network 5xx returns POST /api/save → 500 with body",
    net.text.includes(`POST ${SITE}/api/save → 500`) && net.text.includes('{"error":"db timeout"}'),
    net.text,
  );
  const con = await call("get_console", { recording: created.id, logLevel: ["error"] });
  check("MCP get_console errors include the exception", con.text.includes("Boom after save"), con.text);
  if (speech) {
    const tr = await call("get_transcript", { recording: created.id, format: "text" });
    check("MCP get_transcript has the spoken words", /save/i.test(tr.text) && /timeout/i.test(tr.text), tr.text);
  }
  const frames = await call("get_frames", {
    recording: created.id,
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
  await mcp.close();

  // 10. The viewer, as a person opens the pasted link.
  const viewer = await context.newPage();
  await viewer.setViewportSize({ width: 1440, height: 900 });
  await viewer.goto(`http://localhost:${PORT}/r/${created.id}`);
  await viewer.locator("[data-event]").first().waitFor({ timeout: 10_000 });
  const rows = await viewer.locator("[data-event]").count();
  check("viewer /r/<id> renders event rows", rows > 0, rows);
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
  const row = viewer.locator("[data-event='tab']", { hasText: "Switched to" }).first().locator("button");
  await row.click();
  await viewer.waitForTimeout(250);
  const rowT = (await state()).t;
  const rowStep = (await key("ArrowRight")).t - rowT;
  const rowSpace = !(await key("Space")).paused;
  await key("k");
  check("player: → and Space work right after clicking an event row", near(rowStep, 5) && rowSpace, JSON.stringify({ rowStep, rowSpace }));
  // Copy link sits in the header; after a click there Space must still reach the player.
  await viewer.getByRole("button", { name: /^Copy link/ }).click();
  const copySpace = !(await key("Space")).paused;
  await key("k");
  check("player: Space plays right after clicking Copy link", copySpace);
  // Clicking a transport button while editing the title still saves the title and hands the keys back to the player.
  await viewer.getByRole("textbox", { name: "Recording title" }).click();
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
  await viewer.goto(`http://localhost:${PORT}/`);
  const card = viewer.locator(`a[href="/r/${created.id}"]`);
  const listedInLibrary = await card.waitFor({ timeout: 10_000 }).then(
    () => true,
    () => false,
  );
  check("library lists the recording", listedInLibrary && (await card.count()) === 1);
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "library.png") });

  // 11. The narrowest phone width: nothing may push the page sideways or clip a card.
  await viewer.setViewportSize({ width: 320, height: 700 });
  await card.waitFor({ timeout: 10_000 });
  // The card must stay inside main's padding, not just inside the viewport: a 300px card in a 280px column clips its border.
  const fit = await card.evaluate((a) => {
    const main = document.querySelector("main")!;
    const column = main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight);
    return { cardRight: a.closest("[data-slot=card]")!.getBoundingClientRect().right, column };
  });
  check("library card fits a 320px viewport", fit.cardRight <= fit.column, JSON.stringify(fit));
  await viewer.screenshot({ path: join(EVIDENCE, "ui", "library-320.png"), fullPage: true });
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

  await writeFile(join(EVIDENCE, "recording-id.txt"), `${created.id}\n${link}\n`);
} catch (err) {
  check("journey ran without throwing", false, (err as Error).stack ?? err);
} finally {
  await context.close().catch(() => {});
  site.close();
  const failed = checks.filter((c) => !c.ok);
  exitCode = failed.length ? 1 : 0;
  await writeFile(
    join(EVIDENCE, "summary.json"),
    JSON.stringify({ ok: exitCode === 0, port: PORT, tapeHome: env.TAPE_HOME, speech, checks }, null, 2) + "\n",
  );
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed. Evidence: ${EVIDENCE}`);
}
process.exit(exitCode);
