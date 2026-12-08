// Extension page-hook edge cases: late injection into already-open tabs and XHRs opened while idle.
import { cp, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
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

beforeAll(async () => {
  site = await startSite();
  session = await startSession();
}, 60_000);

afterAll(async () => {
  await session?.close();
  site?.close();
});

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
  // A last event from the page: once it is stored, so is anything the hook reported before it. A stop drops what the
  // worker still holds, which would hide a stale report.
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
