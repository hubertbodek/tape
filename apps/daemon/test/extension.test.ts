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

describe("extension source maps (sourcemap.js)", () => {
  type Frame = { url: string; line: number; column: number };
  type SourceMapApi = {
    resolveFrame(frame: Frame, origin: string, scripts?: string[]): Promise<{ file: string; line?: number; column?: number }>;
    displayPath(url: string): string;
  };

  async function load(files: Record<string, string>) {
    const fetched: string[] = [];
    const sandbox: Record<string, unknown> = {
      URL,
      TextDecoder,
      atob,
      fetch: async (url: string) => {
        fetched.push(url);
        const body = files[url];
        return body === undefined ? new Response("", { status: 404 }) : new Response(body);
      },
    };
    sandbox.globalThis = sandbox;
    const { runInNewContext } = await import("node:vm");
    runInNewContext(await readFile(join(ROOT, "apps/extension/sourcemap.js"), "utf8"), sandbox);
    return { api: sandbox.tapeSourceMap as SourceMapApi, fetched };
  }

  // What a dev server sends: TSX turned into JS with an inline map, so positions in the browser's stack are shifted.
  const SOURCE = [
    'import { useState } from "react";',
    "",
    "interface Props {",
    "  label: string;",
    '  tone?: "primary" | "quiet";',
    "}",
    "",
    "export function SaveButton({ label }: Props) {",
    "  const [busy] = useState(false);",
    "  return (",
    "    <button disabled={busy}>",
    "      {label}",
    "    </button>",
    "  );",
    "}",
  ].join("\n");

  async function devModule() {
    const { transform } = await import("esbuild");
    const out = await transform(SOURCE, {
      loader: "tsx",
      jsx: "automatic",
      jsxDev: true,
      sourcemap: "inline",
      sourcefile: "SaveButton.tsx",
      banner: "// HMR preamble\n// another line\n",
    });
    const lines = out.code.split("\n");
    const line = lines.findIndex((l) => l.includes('jsxDEV("button"'));
    return { code: out.code, frame: { line: line + 1, column: lines[line]!.indexOf("jsxDEV") + 1 } };
  }

  it("maps a stack position in transformed dev-server code back to the line in the source file", async () => {
    const { code, frame } = await devModule();
    const url = "http://localhost:5173/src/SaveButton.tsx?t=1712";
    const { api } = await load({ [url]: code });
    expect(frame.line).not.toBe(11);
    const resolved = await api.resolveFrame({ url, ...frame }, "http://localhost:5173");
    expect(resolved).toEqual({ file: "src/SaveButton.tsx", line: 11, column: 5 });
  });

  it("follows an external map and fetches only from the page's own origin", async () => {
    const { code, frame } = await devModule();
    const map = Buffer.from(code.split("sourceMappingURL=data:application/json;base64,")[1]!.trim(), "base64").toString();
    const url = "http://localhost:3000/_next/static/chunks/app.js";
    const { api, fetched } = await load({
      [url]: code.replace(/\/\/# sourceMappingURL=.*/, "//# sourceMappingURL=app.js.map"),
      [`${url}.map`]: map.replace('"SaveButton.tsx"', '"webpack://_N_E/./src/SaveButton.tsx"'),
    });
    expect(await api.resolveFrame({ url, ...frame }, "http://localhost:3000")).toEqual({ file: "src/SaveButton.tsx", line: 11, column: 5 });

    fetched.length = 0;
    const other = await api.resolveFrame({ url: "https://cdn.example.com/x.js", line: 3, column: 4 }, "http://localhost:3000");
    expect(other).toEqual({ file: "x.js", line: 3, column: 4 });
    expect(fetched).toEqual([]);
  });

  it("keeps the browser's position when a script has no source map", async () => {
    const url = "http://localhost:8080/app.js";
    const { api } = await load({ [url]: "console.log(1)" });
    expect(await api.resolveFrame({ url, line: 10, column: 2 }, "http://localhost:8080")).toEqual({ file: "app.js", line: 10, column: 2 });
  });

  // What webpack's eval-source-map dev build (Next.js --webpack) sends: each module is a string run with eval, ending
  // with its inline map and its webpack-internal:/// name, inside a chunk whose URL the stack never mentions.
  const MODULE = "webpack-internal:///(app-pages-browser)/./app/components/SaveButton.tsx";
  async function webpackChunk(banner = "") {
    const { transform } = await import("esbuild");
    const out = await transform(SOURCE, {
      loader: "tsx",
      jsx: "automatic",
      jsxDev: true,
      sourcemap: "inline",
      // webpack's maps name the file on disk.
      sourcefile: "/Users/jane/shop/app/components/SaveButton.tsx",
      banner: `${banner}"use strict";\n`,
    });
    const lines = out.code.split("\n");
    const line = lines.findIndex((l) => l.includes('jsxDEV("button"'));
    const chunk = `(self.webpackChunk = self.webpackChunk || []).push([["app/page"], {
"(app-pages-browser)/./app/components/SaveButton.tsx": (function (module, exports, require) {
eval(${JSON.stringify(`${out.code}\n//# sourceURL=${MODULE}`)});
})}]);`;
    return { chunk, frame: { url: MODULE, line: line + 1, column: lines[line]!.indexOf("jsxDEV") + 1 } };
  }

  it("maps a webpack-internal:/// frame through the module's map inside the page's scripts", async () => {
    const { chunk, frame } = await webpackChunk();
    const page = "http://localhost:3000/_next/static/chunks/app/page.js";
    const { api, fetched } = await load({ [page]: chunk, "http://localhost:3000/_next/static/chunks/main-app.js": "/* framework */" });
    const scripts = ["https://cdn.example.com/analytics.js", "http://localhost:3000/_next/static/chunks/main-app.js", page];
    expect(await api.resolveFrame(frame, "http://localhost:3000", scripts)).toEqual({
      file: "/Users/jane/shop/app/components/SaveButton.tsx",
      line: 11,
      column: 5,
    });
    expect(fetched).not.toContain("https://cdn.example.com/analytics.js");

    // Without the page's scripts there is nothing to look in: the browser's position stays.
    const { api: bare } = await load({});
    expect(await bare.resolveFrame(frame, "http://localhost:3000")).toEqual({
      file: "app/components/SaveButton.tsx",
      line: frame.line,
      column: frame.column,
    });
  });

  it("uses the first script that has the module, so a hot update listed first wins over the chunk it replaced", async () => {
    const edited = await webpackChunk("// a line the edit added\n// and another\n");
    const stale = await webpackChunk();
    const hot = "http://localhost:3000/_next/static/webpack/app/page.0076aa.hot-update.js";
    const page = "http://localhost:3000/_next/static/chunks/app/page.js";
    const { api } = await load({ [hot]: edited.chunk, [page]: stale.chunk });
    expect(edited.frame.line).not.toBe(stale.frame.line);
    expect(await api.resolveFrame(edited.frame, "http://localhost:3000", [hot, page])).toMatchObject({ line: 11, column: 5 });
  });

  it("names files the way the project does", async () => {
    const { api } = await load({});
    expect(api.displayPath("http://localhost:5173/src/views/Recording.tsx?t=1")).toBe("src/views/Recording.tsx");
    expect(api.displayPath("http://localhost:5173/@fs/Users/jane/app/shared/Button.tsx")).toBe("/Users/jane/app/shared/Button.tsx");
    expect(api.displayPath("webpack://_N_E/./app/page.tsx?abc")).toBe("app/page.tsx");
    expect(api.displayPath("webpack-internal:///(app-pages-browser)/./src/Nav.tsx")).toBe("src/Nav.tsx");
    expect(api.displayPath("turbopack:///[project]/src/app/page.tsx")).toBe("src/app/page.tsx");
    expect(api.displayPath("file:///Users/jane/app/src/App.tsx")).toBe("/Users/jane/app/src/App.tsx");
  });
});
