import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  allowedExtensionOrigins,
  CHROME_WEB_STORE_ID,
  chromeWebStoreUrl,
  EXTENSION_IDS,
  resolveChromeWebStoreId,
  UNPACKED_EXTENSION_ID,
} from "../src/core/extension.ts";
import { DEFAULT_EXTENSION_SRC, DEFAULT_STORE_ICON_128, isValidChromeVersion, packExtension } from "../../../scripts/pack-extension.mts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

describe("extension IDs and Chrome Web Store URL", () => {
  it("pins the unpacked ID and validates store IDs strictly", () => {
    expect(EXTENSION_IDS).toContain(UNPACKED_EXTENSION_ID);
    expect(resolveChromeWebStoreId({})).toBe(CHROME_WEB_STORE_ID);
    if (CHROME_WEB_STORE_ID) {
      expect(EXTENSION_IDS).toContain(CHROME_WEB_STORE_ID);
      expect(chromeWebStoreUrl(CHROME_WEB_STORE_ID)).toBe(`https://chromewebstore.google.com/detail/tape-capture/${CHROME_WEB_STORE_ID}`);
    }

    const validId = "abcdefghijklmnopabcdefghijklmnop";
    expect(chromeWebStoreUrl(validId)).toBe(`https://chromewebstore.google.com/detail/tape-capture/${validId}`);
    expect(chromeWebStoreUrl(`  ${validId}  `)).toBe(`https://chromewebstore.google.com/detail/tape-capture/${validId}`);
    expect(chromeWebStoreUrl(null)).toBeNull();
    expect(chromeWebStoreUrl("")).toBeNull();
    expect(chromeWebStoreUrl("short")).toBeNull();
    expect(chromeWebStoreUrl("ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP")).toBeNull();
    expect(chromeWebStoreUrl("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")).toBeNull();
  });

  it("merges unpacked ID, TAPE_CHROME_WEB_STORE_ID, and TAPE_EXTENSION_IDS into allowed origins", () => {
    const storeId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const extraId = "cccccccccccccccccccccccccccccccc";
    expect(resolveChromeWebStoreId({ TAPE_CHROME_WEB_STORE_ID: storeId })).toBe(storeId);
    expect(resolveChromeWebStoreId({ TAPE_CHROME_WEB_STORE_ID: "not-a-valid-id" })).toBe(CHROME_WEB_STORE_ID);

    const origins = allowedExtensionOrigins({
      TAPE_CHROME_WEB_STORE_ID: storeId,
      TAPE_EXTENSION_IDS: ` ${extraId} , `,
    });
    expect(origins.has(`chrome-extension://${UNPACKED_EXTENSION_ID}`)).toBe(true);
    expect(origins.has(`chrome-extension://${storeId}`)).toBe(true);
    expect(origins.has(`chrome-extension://${extraId}`)).toBe(true);
  });
});

describe("packExtension (Chrome Web Store zip)", () => {
  it("validates Chrome extension version strings strictly", () => {
    for (const ok of ["0.1.0", "1", "1.0.0.0", "0.0.0.1", "65535.0.65535"]) {
      expect(isValidChromeVersion(ok)).toBe(true);
    }
    for (const bad of ["", "0", "0.0", "0.0.0.0", "01.0", "1.02", "65536", "1.2.3.4.5", "1.0.0-beta", null]) {
      expect(isValidChromeVersion(bad)).toBe(false);
    }
  });

  it("builds a reproducible, valid zip with key stripped, padded 128px store icon, and dev files excluded", async () => {
    const work = await mkdtemp(join(tmpdir(), "tape-pack-test-"));
    try {
      const zip1 = join(work, "one.zip");
      const zip2 = join(work, "two.zip");
      const r1 = await packExtension(DEFAULT_EXTENSION_SRC, zip1);
      const r2 = await packExtension(DEFAULT_EXTENSION_SRC, zip2);

      expect(r1.sha256).toBe(r2.sha256);
      expect(await readFile(zip1)).toEqual(await readFile(zip2));
      expect(r1.files).toContain("manifest.json");
      expect(r1.files).toContain("sw.js");
      expect(r1.files).toContain("icons/128.png");
      expect(r1.files).not.toContain("package.json");
      expect(r1.files).not.toContain("version.json");

      // Validate ZIP integrity, extracted manifest, and padded 128px store icon using system unzip.
      execFileSync("unzip", ["-t", zip1], { stdio: "pipe" });
      const manifestText = execFileSync("unzip", ["-p", zip1, "manifest.json"], { encoding: "utf8" });
      const manifest = JSON.parse(manifestText) as Record<string, unknown>;
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.key).toBeUndefined();
      expect(manifest.update_url).toBeUndefined();
      expect(manifest.permissions).not.toContain("tabs");
      expect(String(manifest.name).length).toBeLessThanOrEqual(75);
      expect(String(manifest.description).length).toBeLessThanOrEqual(132);

      const packedIcon128 = execFileSync("unzip", ["-p", zip1, "icons/128.png"]);
      expect(packedIcon128.equals(await readFile(DEFAULT_STORE_ICON_128))).toBe(true);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("omits version.json and dotfiles even if present in the source directory", async () => {
    const work = await mkdtemp(join(tmpdir(), "tape-pack-dirty-"));
    try {
      const src = join(work, "ext");
      await cp(DEFAULT_EXTENSION_SRC, src, { recursive: true });
      await writeFile(join(src, "version.json"), JSON.stringify({ hash: "deadbeef1234" }));
      await writeFile(join(src, ".DS_Store"), "junk");
      const res = await packExtension(src, join(work, "out.zip"));
      expect(res.files).not.toContain("version.json");
      expect(res.files).not.toContain(".DS_Store");
      expect(res.files).not.toContain("package.json");
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("rejects invalid manifests, symlinks, and output paths inside the source directory", async () => {
    const work = await mkdtemp(join(tmpdir(), "tape-pack-invalid-"));
    try {
      const src = join(work, "ext");
      await cp(DEFAULT_EXTENSION_SRC, src, { recursive: true });
      const manifestPath = join(src, "manifest.json");
      const base = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;

      await expect(packExtension(src, join(src, "inside.zip"))).rejects.toThrow(/inside the extension source/);

      await writeFile(manifestPath, JSON.stringify({ ...base, update_url: "https://example.com/update.xml" }));
      await expect(packExtension(src, join(work, "bad1.zip"))).rejects.toThrow(/update_url/);

      await writeFile(manifestPath, JSON.stringify({ ...base, version: "0.0" }));
      await expect(packExtension(src, join(work, "bad-ver1.zip"))).rejects.toThrow(/version/);

      await writeFile(manifestPath, JSON.stringify({ ...base, version: "1.65536" }));
      await expect(packExtension(src, join(work, "bad-ver2.zip"))).rejects.toThrow(/version/);

      await writeFile(manifestPath, JSON.stringify({ ...base, description: "x".repeat(133) }));
      await expect(packExtension(src, join(work, "bad2.zip"))).rejects.toThrow(/description/);

      await writeFile(manifestPath, JSON.stringify({ ...base, background: { service_worker: "missing.js" } }));
      await expect(packExtension(src, join(work, "bad3.zip"))).rejects.toThrow(/missing\.js/);

      await writeFile(manifestPath, JSON.stringify(base));
      await symlink(join(src, "sw.js"), join(src, "link.js"));
      await expect(packExtension(src, join(work, "bad-link.zip"))).rejects.toThrow(/symlinks/);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe("Chrome Web Store assets", () => {
  const dir = join(ROOT, "assets", "chrome-web-store");

  async function pngMeta(file: string) {
    const buf = await readFile(join(dir, file));
    expect(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      bitDepth: buf[24],
      colorType: buf[25],
    };
  }

  it("ships store icon (128x128 RGBA), 3 screenshots (1280x800 RGB24), and promo tiles (440x280, 1400x560 RGB24)", async () => {
    expect(await pngMeta("icon-128.png")).toEqual({ width: 128, height: 128, bitDepth: 8, colorType: 6 });
    expect(await pngMeta("promo-small-440x280.png")).toEqual({ width: 440, height: 280, bitDepth: 8, colorType: 2 });
    expect(await pngMeta("promo-marquee-1400x560.png")).toEqual({ width: 1400, height: 560, bitDepth: 8, colorType: 2 });
    for (const shot of ["screenshot-1-recording-popup.png", "screenshot-2-viewer-network.png", "screenshot-3-connected-popup.png"]) {
      expect(await pngMeta(shot)).toEqual({ width: 1280, height: 800, bitDepth: 8, colorType: 2 });
    }
  });
});
