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
import { createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";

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
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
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
  // No blur: right after a click on a transport button, Space must still play and pause, not press that button again.
  const spacePaused = (await key("Space")).paused;
  await viewer.getByRole("button", { name: /^Playback speed/ }).click();
  const afterSpeed = await key("Space");
  const kPaused = (await key("k")).paused;
  const kPlayed = !(await key("k")).paused;
  await key("k");
  check(
    "player: Space and K play and pause, also right after clicking a transport button",
    spacePaused && !afterSpeed.paused && afterSpeed.rate === 1.5 && kPaused && kPlayed,
    JSON.stringify({ spacePaused, afterSpeed, kPaused, kPlayed }),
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
  await strip.focus(); // Home is the TapeStrip's own key
  const home = (await key("Home")).t;
  await blur();
  const steps = { home, right: (await key("ArrowRight")).t, l: (await key("l")).t, j: (await key("j")).t };
  check(
    "player: Home on the TapeStrip, then → (5 s), L and J (10 s) seek",
    steps.home === 0 && near(steps.right, 5) && near(steps.l, 15) && near(steps.j, 5),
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
  const speedUp = (await key(">")).rate;
  const speedDown = (await key("<")).rate;
  const speedClick = await viewer
    .getByRole("button", { name: /^Playback speed/ })
    .click()
    .then(state);
  check(
    "player: < > and the speed button step through 1×, 1.5×, 2×",
    speedUp === 2 && speedDown === 1.5 && speedClick.rate === 2,
    JSON.stringify({ speedUp, speedDown, speedClick: speedClick.rate }),
  );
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
  const fsOn = (await key("f")).fullscreen;
  if (fsOn) await viewer.screenshot({ path: join(EVIDENCE, "ui", "recording-fullscreen.png") });
  const fsOff = !(await key("f")).fullscreen;
  check("player: F enters and leaves full screen", fsOn && fsOff, JSON.stringify({ fsOn, fsOff }));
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
