// Chrome Web Store extension packaging and update_url reload-guard e2e tests.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { expect, it } from "vitest";
import { DEFAULT_EXTENSION_SRC, packExtension } from "../../../../scripts/pack-extension.mts";
import { UNPACKED_EXTENSION_ID } from "../../src/core/extension.ts";
import { RecordingStore } from "../../src/core/store.ts";
import { startDaemon, type Daemon } from "../../src/daemon/server.ts";
import { extensionWorker, noPlaywrightTimeouts, until } from "./setup.ts";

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
      noPlaywrightTimeouts(setup);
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
    noPlaywrightTimeouts(storeCtx);
    const sw = await extensionWorker(storeCtx);
    await until(() => logs.some((l) => l.includes("extension connected:")), "the store copy to connect");
    // Time for a regression to reload: it would do so on the daemon's hello, within milliseconds. Nothing here
    // waits on this window to pass, so a slow runner can only shorten what it watches, never fail a good build.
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

    process.env.TAPE_CHROME_WEB_STORE_ID = expectedZipId;
    zipDaemon = await startDaemon({
      store: new RecordingStore(join(work, "zip-home")),
      port: 0,
      process: { transcribe: false },
      log: () => {},
    }).finally(() => delete process.env.TAPE_CHROME_WEB_STORE_ID);

    // Rewrite port before loading so the extracted worker never contacts the user's :47823 daemon.
    const zipSwFile = join(extracted, "sw.js");
    await writeFile(zipSwFile, (await readFile(zipSwFile, "utf8")).replaceAll("47823", String(zipDaemon.port)));

    zipCtx = await chromium.launchPersistentContext(join(work, "profile-zip"), {
      channel: "chromium",
      headless: true,
      args: [`--disable-extensions-except=${extracted}`, `--load-extension=${extracted}`],
    });
    noPlaywrightTimeouts(zipCtx);
    const zipSw = await extensionWorker(zipCtx);
    const zipId = new URL(zipSw.url()).host;
    expect(zipId).toBe(expectedZipId);
    const connected = zipDaemon;
    await until(() => connected.extensions().length > 0, "the store zip to connect");
    expect(zipDaemon.extensions()).toHaveLength(1);
  } finally {
    await zipCtx?.close();
    await zipDaemon?.close();
    await storeCtx?.close();
    await storeDaemon?.close();
    await rm(work, { recursive: true, force: true });
  }
}, 60_000);
