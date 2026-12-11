#!/usr/bin/env node
// Renders Chrome Web Store graphic assets into assets/chrome-web-store/:
//   icon-128.png                    128x128 RGBA PNG (96x96 tile + 16px transparent padding)
//   promo-small-440x280.png         440x280 24-bit RGB PNG (no alpha)
//   promo-marquee-1400x560.png      1400x560 24-bit RGB PNG (no alpha)
//   screenshot-1-recording-popup.png 1280x800 24-bit RGB PNG (no alpha)
//   screenshot-2-viewer-network.png  1280x800 24-bit RGB PNG (no alpha)
//   screenshot-3-connected-popup.png 1280x800 24-bit RGB PNG (no alpha)
//
// Run from the repo root after `bun run --cwd apps/ui build`:
//   node assets/chrome-web-store/render-assets.mts
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import WebSocket from "ws";
import { UNPACKED_EXTENSION_ID } from "../../apps/daemon/src/core/extension.ts";
import { findTool } from "../../apps/daemon/src/core/media.ts";
import { processRecording } from "../../apps/daemon/src/core/process.ts";
import { RecordingStore } from "../../apps/daemon/src/core/store.ts";
import type { CapturedEvent } from "../../apps/daemon/src/core/types.ts";
import { startDaemon } from "../../apps/daemon/src/daemon/server.ts";

const OUT = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(OUT, "..", "..");
const FFMPEG = findTool("ffmpeg", "TAPE_FFMPEG");

function toRgb24Png(src: string, dest: string) {
  execFileSync(FFMPEG, ["-v", "error", "-y", "-i", src, "-pix_fmt", "rgb24", dest]);
}

async function renderHtml(
  browser: Browser,
  html: string,
  width: number,
  height: number,
  outPath: string,
  opts: { omitBackground?: boolean; rgb24?: boolean } = {},
) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: "load" });
  const raw = opts.rgb24 ? `${outPath}.rgba.png` : outPath;
  await page.screenshot({ path: raw, omitBackground: opts.omitBackground ?? false });
  await page.close();
  if (opts.rgb24) {
    toRgb24Png(raw, outPath);
    await rm(raw, { force: true });
  }
}

const TAPE_MARK_SVG = (body: string, hub: string) =>
  `<svg viewBox="3 6 27 20" xmlns="http://www.w3.org/2000/svg" style="display:block;width:100%;height:100%">
    <circle cx="13" cy="16" r="7.5" fill="none" stroke="${body}" stroke-width="5"/>
    <rect x="13" y="21" width="17" height="5" fill="${body}"/>
    <circle cx="13" cy="16" r="2.25" fill="${hub}"/>
  </svg>`;

/** Embeds the real apps/extension/popup.html CSS + markup with mocked chrome.runtime state. */
async function popupFrameHtml(state: {
  connected: boolean;
  recording: { id: string; startedAtMs: number; scope: "activeTab" | "allTabs" } | null;
  counts: { network: number; console: number; click: number };
}) {
  const raw = await readFile(join(ROOT, "apps", "extension", "popup.html"), "utf8");
  const popupJs = await readFile(join(ROOT, "apps", "extension", "popup.js"), "utf8");
  const mock = `<script>
    window.chrome = {
      runtime: {
        sendMessage(_msg, cb) { cb(${JSON.stringify(state)}); }
      }
    };
  </script><script>${popupJs}</script>`;
  return raw.replace('<script src="popup.js"></script>', mock);
}

async function seedDemoVideo(page: Page, videoPath: string) {
  // Renders a crisp dark app screen frame (not a noisy test pattern) as a 6-second MP4.
  const framePath = `${videoPath}.png`;
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.setContent(`<!doctype html><html><body style="margin:0;width:1280px;height:720px;background:#0e0e10;color:#f4f4f5;font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;display:flex;flex-direction:column;">
    <div style="height:44px;background:#18181b;border-bottom:1px solid #27272a;display:flex;align-items:center;padding:0 20px;gap:12px;">
      <div style="display:flex;gap:7px;"><span style="width:11px;height:11px;border-radius:50%;background:#3f3f46"></span><span style="width:11px;height:11px;border-radius:50%;background:#3f3f46"></span><span style="width:11px;height:11px;border-radius:50%;background:#3f3f46"></span></div>
      <div style="margin:0 auto;background:#09090b;border:1px solid #27272a;padding:4px 14px;border-radius:6px;color:#a1a1aa;font:13px ui-monospace,SFMono-Regular,Menlo,monospace;">localhost:3000/settings</div>
    </div>
    <div style="max-width:560px;margin:72px auto 0;width:100%;padding:0 24px;">
      <div style="font-size:24px;font-weight:600;letter-spacing:-0.02em;margin-bottom:6px;">Workspace settings</div>
      <div style="color:#a1a1aa;margin-bottom:28px;">Configure notification defaults for this project.</div>
      <div style="background:#18181b;border:1px solid #27272a;padding:24px;display:flex;flex-direction:column;gap:18px;">
        <div>
          <div style="font-size:12px;color:#a1a1aa;margin-bottom:6px;font-weight:500;">Notification email</div>
          <div style="background:#09090b;border:1px solid #3f3f46;padding:10px 12px;color:#f4f4f5;">ada@example.com</div>
        </div>
        <div>
          <div style="font-size:12px;color:#a1a1aa;margin-bottom:6px;font-weight:500;">Theme</div>
          <div style="background:#09090b;border:1px solid #3f3f46;padding:10px 12px;color:#f4f4f5;">Dark</div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;padding-top:6px;">
          <div style="color:#f87171;font:13px ui-monospace,SFMono-Regular,Menlo,monospace;">Error: Failed to save settings (500 db timeout)</div>
          <div style="background:#f4f4f5;color:#09090b;font-weight:600;padding:8px 16px;">Save changes</div>
        </div>
      </div>
    </div>
  </body></html>`);
  await page.screenshot({ path: framePath });
  execFileSync(FFMPEG, [
    "-v",
    "error",
    "-y",
    "-loop",
    "1",
    "-i",
    framePath,
    "-t",
    "6",
    "-r",
    "30",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    videoPath,
  ]);
  await rm(framePath, { force: true });
}

const browser = await chromium.launch();
const work = await mkdtemp(join(tmpdir(), "tape-cws-assets-"));
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;

try {
  // 1. Store Icon: 128x128 RGBA PNG, 96x96 rounded square centered (16px transparent margin each side)
  //    with a subtle translucent light border so it stays clear on dark backgrounds.
  await renderHtml(
    browser,
    `<!doctype html><html><body style="margin:0;width:128px;height:128px;background:transparent;display:grid;place-items:center;">
      <div style="width:96px;height:96px;border-radius:21px;background:#111111;box-sizing:border-box;border:1px solid rgba(255,255,255,0.16);display:grid;place-items:center;">
        <div style="width:62px;height:46px;">${TAPE_MARK_SVG("#ffffff", "#e5342b")}</div>
      </div>
    </body></html>`,
    128,
    128,
    join(OUT, "icon-128.png"),
    { omitBackground: true, rgb24: false },
  );

  // 2. Small Promotional Tile: 440x280 24-bit RGB PNG (no alpha), full bleed, minimal brand composition.
  await renderHtml(
    browser,
    `<!doctype html><html><body style="margin:0;width:440px;height:280px;background:#111111;color:#ffffff;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;flex-direction:column;justify-content:center;align-items:center;position:relative;overflow:hidden;">
      <div style="position:absolute;inset:0;background:radial-gradient(circle at 22% 20%, rgba(229,52,43,0.18), transparent 52%), linear-gradient(180deg, #161616 0%, #0e0e0e 100%);"></div>
      <div style="position:relative;display:flex;align-items:center;gap:20px;">
        <div style="width:76px;height:56px;">${TAPE_MARK_SVG("#ffffff", "#ff4a3d")}</div>
        <div style="font-size:62px;font-weight:700;letter-spacing:-0.05em;line-height:1;">tape</div>
      </div>
      <div style="position:relative;margin-top:20px;display:flex;align-items:center;gap:8px;padding:6px 12px;border:1px solid #2a2a2a;background:#181818;font:500 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0.08em;text-transform:uppercase;color:#d4d4d8;">
        <span style="width:7px;height:7px;border-radius:50%;background:#ff4a3d;"></span>
        Browser Capture
      </div>
    </body></html>`,
    440,
    280,
    join(OUT, "promo-small-440x280.png"),
    { rgb24: true },
  );

  // 3. Marquee Promotional Tile: 1400x560 24-bit RGB PNG (no alpha), full bleed.
  await renderHtml(
    browser,
    `<!doctype html><html><body style="margin:0;width:1400px;height:560px;background:#111111;color:#ffffff;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:space-between;padding:0 96px;box-sizing:border-box;position:relative;overflow:hidden;">
      <div style="position:absolute;inset:0;background:radial-gradient(circle at 14% 24%, rgba(255,74,61,0.16), transparent 44%), linear-gradient(135deg, #141414 0%, #0b0b0b 100%);"></div>
      <div style="position:relative;display:flex;flex-direction:column;gap:26px;max-width:600px;">
        <div style="display:flex;align-items:center;gap:24px;">
          <div style="width:88px;height:65px;">${TAPE_MARK_SVG("#ffffff", "#ff4a3d")}</div>
          <div style="font-size:78px;font-weight:700;letter-spacing:-0.055em;line-height:1;">tape</div>
        </div>
        <div style="font-size:28px;line-height:1.3;color:#d4d4d8;letter-spacing:-0.015em;font-weight:400;">
          Network requests, console logs and clicks synced with your local Mac recording.
        </div>
        <div style="display:flex;gap:10px;font:500 13px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0.06em;text-transform:uppercase;color:#a1a1aa;">
          <span style="padding:8px 12px;border:1px solid #2a2a2a;background:#181818;">100% Local</span>
          <span style="padding:8px 12px;border:1px solid #2a2a2a;background:#181818;">Fetch &amp; XHR Bodies</span>
          <span style="padding:8px 12px;border:1px solid #2a2a2a;background:#181818;">MCP Ready</span>
        </div>
      </div>
      <div style="position:relative;width:500px;border:1px solid #2a2a2a;background:#141414;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;">
        <div style="display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid #2a2a2a;">
          <span style="width:9px;height:9px;border-radius:50%;background:#ff4a3d;box-shadow:0 0 0 4px rgba(255,74,61,0.22);"></span>
          <span style="color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-weight:500;">Recording the active tab</span>
          <span style="margin-left:auto;color:#f4f4f5;">REC 0:14</span>
        </div>
        <div style="display:flex;flex-direction:column;">
          <div style="display:flex;gap:12px;padding:12px 18px;border-bottom:1px solid #232323;color:#a1a1aa;"><span style="color:#71717a;">0:02</span><span style="color:#f4f4f5;">CLICK</span><span>button[data-testid="save"]</span></div>
          <div style="display:flex;gap:12px;padding:12px 18px;border-bottom:1px solid #232323;background:rgba(255,74,61,0.08);"><span style="color:#71717a;">0:03</span><span style="color:#ff4a3d;font-weight:600;">POST 500</span><span style="color:#f4f4f5;">/api/settings</span></div>
          <div style="display:flex;gap:12px;padding:12px 18px;border-bottom:1px solid #232323;"><span style="color:#71717a;">0:03</span><span style="color:#ff4a3d;font-weight:600;">ERROR</span><span style="color:#e4e4e7;">Save failed: db timeout</span></div>
          <div style="display:flex;gap:12px;padding:12px 18px;color:#a1a1aa;"><span style="color:#71717a;">0:04</span><span style="color:#4cc38a;">REDACTED</span><span>authorization, cookie</span></div>
        </div>
      </div>
    </body></html>`,
    1400,
    560,
    join(OUT, "promo-marquee-1400x560.png"),
    { rgb24: true },
  );

  // 4. Screenshot 1 (1280x800, 24-bit RGB): Browser showing an app page + the real popup.html recording state.
  const recPopupHtml = await popupFrameHtml({
    connected: true,
    recording: { id: "demo1", startedAtMs: Date.now() - 14_000, scope: "activeTab" },
    counts: { network: 6, console: 2, click: 3 },
  });
  const recPopupDataUri = `data:text/html;charset=utf-8,${encodeURIComponent(recPopupHtml)}`;
  await renderHtml(
    browser,
    `<!doctype html><html><body style="margin:0;width:1280px;height:800px;background:#f4f4f5;color:#111111;font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;display:flex;flex-direction:column;position:relative;overflow:hidden;">
      <div style="height:48px;background:#ffffff;border-bottom:1px solid #d6d6d6;display:flex;align-items:center;padding:0 18px;gap:14px;">
        <div style="display:flex;gap:8px;">
          <span style="width:12px;height:12px;border-radius:50%;background:#e4e4e7;"></span>
          <span style="width:12px;height:12px;border-radius:50%;background:#e4e4e7;"></span>
          <span style="width:12px;height:12px;border-radius:50%;background:#e4e4e7;"></span>
        </div>
        <div style="flex:1;max-width:680px;margin:0 auto;height:30px;background:#f4f4f5;border:1px solid #e4e4e7;display:flex;align-items:center;padding:0 12px;font:13px ui-monospace,SFMono-Regular,Menlo,monospace;color:#52525b;">
          http://localhost:3000/settings
        </div>
        <div style="display:flex;align-items:center;gap:6px;padding:3px 7px;background:#111111;border-radius:5px;position:relative;">
          <div style="width:18px;height:14px;">${TAPE_MARK_SVG("#ffffff", "#e5342b")}</div>
          <span style="background:#e5342b;color:#ffffff;font:700 9px/1 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 4px;border-radius:2px;">REC</span>
        </div>
      </div>
      <div style="flex:1;padding:64px 80px;max-width:740px;">
        <div style="font:500 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0.08em;text-transform:uppercase;color:#71717a;margin-bottom:8px;">Project / Settings</div>
        <h1 style="margin:0 0 8px;font-size:28px;font-weight:600;letter-spacing:-0.025em;">Workspace settings</h1>
        <p style="margin:0 0 28px;color:#5e5e5e;">Update notifications and webhook preferences for your staging environment.</p>
        <div style="background:#ffffff;border:1px solid #d6d6d6;padding:28px;display:flex;flex-direction:column;gap:20px;">
          <div>
            <div style="font-size:12px;font-weight:600;margin-bottom:6px;color:#3f3f46;">Notification email</div>
            <div style="border:1px solid #d6d6d6;padding:10px 12px;background:#fafafa;">ada@example.com</div>
          </div>
          <div>
            <div style="font-size:12px;font-weight:600;margin-bottom:6px;color:#3f3f46;">Webhook secret</div>
            <div style="border:1px solid #d6d6d6;padding:10px 12px;background:#fafafa;letter-spacing:0.12em;">••••••••••••</div>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;padding-top:8px;border-top:1px solid #ececec;">
            <div style="color:#dc2626;font:500 13px ui-monospace,SFMono-Regular,Menlo,monospace;">POST /api/settings → 500 db timeout</div>
            <div style="background:#111111;color:#ffffff;padding:9px 18px;font-size:13px;font-weight:500;">Save changes</div>
          </div>
        </div>
      </div>
      <div style="position:absolute;top:56px;right:18px;width:300px;border:1px solid #d6d6d6;box-shadow:0 20px 50px rgba(0,0,0,0.18);background:#ffffff;overflow:hidden;">
        <iframe src="${recPopupDataUri}" style="display:block;width:300px;height:181px;border:0;"></iframe>
      </div>
    </body></html>`,
    1280,
    800,
    join(OUT, "screenshot-1-recording-popup.png"),
    { rgb24: true },
  );

  // 5. Screenshot 2 & 3: Real Tape daemon + real built React UI (/r/<id> and /setup) at 1280x800.
  const store = new RecordingStore(join(work, "home", "recordings"));
  const start = Date.UTC(2026, 11, 5, 10, 0, 0);
  const meta = await store.create({
    startedAtMs: start,
    title: "Save button returns 500 db timeout",
    captureScope: "activeTab",
    host: { os: "macOS" },
  });
  const demoPage = await browser.newPage();
  await seedDemoVideo(demoPage, store.file(meta.id, "video.mp4"));
  await demoPage.close();

  const demoEvents: CapturedEvent[] = [
    { kind: "navigation", t: start + 200, url: "http://localhost:3000/settings", transition: "reload", tabId: 1 },
    {
      kind: "input",
      t: start + 900,
      selector: 'input[name="email"]',
      value: "ada@example.com",
      tag: "input",
      tabId: 1,
      pageUrl: "http://localhost:3000/settings",
    },
    {
      kind: "input",
      t: start + 1400,
      selector: 'input[name="secret"]',
      value: "••••••••••••",
      tag: "input",
      tabId: 1,
      pageUrl: "http://localhost:3000/settings",
    },
    {
      kind: "click",
      t: start + 1900,
      selector: 'button[data-testid="save-button"]',
      text: "Save changes",
      tag: "button",
      x: 520,
      y: 410,
      tabId: 1,
      pageUrl: "http://localhost:3000/settings",
    },
    {
      kind: "network",
      t: start + 2100,
      requestId: "f1",
      method: "POST",
      url: "http://localhost:3000/api/settings",
      resourceType: "fetch",
      status: 500,
      statusText: "Internal Server Error",
      durationMs: 312,
      requestHeaders: { "content-type": "application/json", authorization: "[redacted]" },
      requestBody: '{"email":"ada@example.com","theme":"dark"}',
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"error":"db timeout","code":"ETIMEDOUT"}',
      mimeType: "application/json",
      tabId: 1,
      pageUrl: "http://localhost:3000/settings",
    },
    {
      kind: "console",
      t: start + 2450,
      level: "error",
      origin: "console",
      message: "Save failed: db timeout {code: 500}",
      stack: "at saveSettings (settings.tsx:48:15)\nat HTMLButtonElement.onClick (settings.tsx:89:7)",
      tabId: 1,
      pageUrl: "http://localhost:3000/settings",
    },
    {
      kind: "network",
      t: start + 2700,
      requestId: "f2",
      method: "GET",
      url: "http://localhost:3000/api/me",
      resourceType: "xhr",
      status: 200,
      durationMs: 28,
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"id":7,"name":"Ada"}',
      mimeType: "application/json",
      tabId: 1,
      pageUrl: "http://localhost:3000/settings",
    },
  ];
  await store.appendEvents(meta.id, demoEvents);
  await store.updateMeta(meta.id, (m) => {
    m.endedAtMs = start + 6000;
    m.sources = [{ id: "demo-ext", name: "Chrome 134", kind: "chromium" }];
  });
  await processRecording(store, meta.id, { transcribe: false });
  // Add a realistic local voiceover transcript so the viewer screenshot shows the synced voiceover strip.
  await writeFile(
    store.file(meta.id, "transcript.json"),
    JSON.stringify(
      [
        { startMs: 400, endMs: 2600, text: "When I click Save changes, the settings endpoint times out with a 500 error." },
        { startMs: 2800, endMs: 5200, text: "The response body shows ETIMEDOUT and the auth header stays redacted." },
      ],
      null,
      2,
    ),
  );
  await store.updateMeta(meta.id, (m) => {
    m.transcript = { status: "done", language: "en", model: "ggml-large-v3-turbo.bin" };
  });

  daemon = await startDaemon({
    store,
    port: 0,
    process: { transcribe: false },
    log: () => {},
  });

  // Connect a real WebSocket client on /ext so the Library header reflects the connected extension.
  const extWs = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext`, {
    origin: `chrome-extension://${UNPACKED_EXTENSION_ID}`,
  });
  await new Promise<void>((resolveWs, rejectWs) => {
    extWs.once("open", () => {
      extWs.send(JSON.stringify({ type: "hello", source: { id: "demo-ext", name: "Chrome 134", kind: "chromium" } }));
      resolveWs();
    });
    extWs.once("error", rejectWs);
  });
  await new Promise((r) => setTimeout(r, 150));

  // Screenshot 2: Real Tape viewer (/r/<id>) at 1280x800 with the 500 network request expanded.
  const viewer = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "light", deviceScaleFactor: 1 });
  await viewer.goto(`${daemon.url}/r/${meta.id}`, { waitUntil: "networkidle" });
  await viewer.waitForTimeout(800);
  await viewer.evaluate(() => {
    const v = document.querySelector("video") as HTMLVideoElement | null;
    if (v) v.currentTime = 2.1;
  });
  await viewer.waitForTimeout(400);
  const rows = viewer.locator("[data-event] > button");
  const n = await rows.count();
  for (let i = 0; i < n; i++) {
    if ((await rows.nth(i).innerText()).includes("POST")) {
      await rows.nth(i).click();
      break;
    }
  }
  await viewer.evaluate(() => {
    const v = document.querySelector("video") as HTMLVideoElement | null;
    if (v) v.currentTime = 2.1;
  });
  await viewer.waitForTimeout(400);
  const s2Raw = join(work, "s2.png");
  await viewer.screenshot({ path: s2Raw });
  toRgb24Png(s2Raw, join(OUT, "screenshot-2-viewer-network.png"));
  await viewer.close();

  // Screenshot 3: Real Tape Library page (connected browser in header) + real popup.html in connected idle state.
  const libPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "light", deviceScaleFactor: 1 });
  await libPage.goto(`${daemon.url}/`, { waitUntil: "networkidle" });
  await libPage.waitForTimeout(600);
  const idlePopupHtml = await popupFrameHtml({
    connected: true,
    recording: null,
    counts: { network: 0, console: 0, click: 0 },
  });
  const idlePopupDataUri = `data:text/html;charset=utf-8,${encodeURIComponent(idlePopupHtml)}`;
  await libPage.evaluate((src) => {
    const wrap = document.createElement("div");
    wrap.style.cssText =
      "position:fixed;top:60px;right:20px;width:300px;border:1px solid #d6d6d6;box-shadow:0 20px 50px rgba(0,0,0,0.16);background:#ffffff;z-index:9999;overflow:hidden;";
    const iframe = document.createElement("iframe");
    iframe.src = src;
    iframe.style.cssText = "display:block;width:300px;height:122px;border:0;";
    wrap.appendChild(iframe);
    document.body.appendChild(wrap);
  }, idlePopupDataUri);
  await libPage.waitForTimeout(400);
  const s3Raw = join(work, "s3.png");
  await libPage.screenshot({ path: s3Raw });
  toRgb24Png(s3Raw, join(OUT, "screenshot-3-connected-popup.png"));
  await libPage.close();
  extWs.close();

  console.log("Rendered all Chrome Web Store assets into", OUT);
} finally {
  await daemon?.close();
  await browser.close();
  await rm(work, { recursive: true, force: true });
}
