#!/usr/bin/env node
// Builds a reproducible Chrome Web Store upload zip from apps/extension (byte-for-byte identical
// across runs on the same Node/zlib version).
//
// Strips the dev-only `key` field from manifest.json (the Chrome Web Store generates its own
// key and item ID on upload), substitutes the 16 px padded store icon for icons/128.png, omits
// unpacked-only files (package.json, version.json, dotfiles), validates manifest fields and
// assets, and writes a deterministic ZIP archive with fixed timestamps and sorted entries.
//
// Usage:
//   npm run extension:pack
//   node scripts/pack-extension.mts [out.zip]
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_EXTENSION_SRC = join(ROOT, "apps", "extension");
export const DEFAULT_STORE_ICON_128 = join(ROOT, "assets", "chrome-web-store", "icon-128.png");

/** Files in apps/extension that belong only to the repo or unpacked dev sync, never the store zip. */
const EXCLUDED_ROOT_FILES = new Set(["package.json", "version.json"]);

/** Chrome Web Store manifest limits (https://developer.chrome.com/docs/webstore/prepare). */
const MAX_NAME_LENGTH = 75;
const MAX_DESCRIPTION_LENGTH = 132;
const VERSION_PART_RE = /^(0|[1-9]\d{0,4})$/;

/** Fixed DOS timestamp (1980-01-01 00:00:00) so identical inputs produce identical zip bytes. */
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;
const UTF8_FLAG = 0x0800;
const UNIX_FILE_MODE = (0o100644 << 16) >>> 0;

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export interface PackResult {
  outPath: string;
  version: string;
  files: string[];
  bytes: number;
  sha256: string;
}

export interface PackOptions {
  /** Override for icons/128.png inside the store zip. Defaults to assets/chrome-web-store/icon-128.png when packing apps/extension. */
  storeIcon128Path?: string | null;
}

/** Validates Chrome extension version rules: 1–4 dot-separated integers 0..65535, no leading zeros, not all zero. */
export function isValidChromeVersion(version: unknown): version is string {
  if (typeof version !== "string") return false;
  const parts = version.split(".");
  if (parts.length < 1 || parts.length > 4) return false;
  let anyNonZero = false;
  for (const part of parts) {
    if (!VERSION_PART_RE.test(part)) return false;
    const n = Number(part);
    if (n > 65535) return false;
    if (n > 0) anyNonZero = true;
  }
  return anyNonZero;
}

/** Builds a deterministic PKZIP archive (sorted entries, fixed mtime, no OS extra fields). */
export function buildDeterministicZip(entries: ZipEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.data;
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw) >>> 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed to extract (2.0)
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0); // central directory header signature
    central.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix, 2.0
    central.writeUInt16LE(20, 6); // version needed to extract
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(UNIX_FILE_MODE, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, payload);
    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig) || buf.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function collectManifestFiles(manifest: Record<string, unknown>): string[] {
  const refs: string[] = [];
  const bg = manifest.background as { service_worker?: unknown } | undefined;
  if (typeof bg?.service_worker === "string") refs.push(bg.service_worker);
  const scripts = manifest.content_scripts as Array<{ js?: unknown; css?: unknown }> | undefined;
  for (const cs of scripts ?? []) {
    for (const f of [...(Array.isArray(cs.js) ? cs.js : []), ...(Array.isArray(cs.css) ? cs.css : [])]) {
      if (typeof f === "string") refs.push(f);
    }
  }
  const action = manifest.action as { default_popup?: unknown; default_icon?: unknown } | undefined;
  if (typeof action?.default_popup === "string") refs.push(action.default_popup);
  const addIcons = (icons: unknown) => {
    if (typeof icons === "string") refs.push(icons);
    else if (icons && typeof icons === "object") {
      for (const v of Object.values(icons)) if (typeof v === "string") refs.push(v);
    }
  };
  addIcons(action?.default_icon);
  addIcons(manifest.icons);
  return [...new Set(refs)];
}

async function walkRuntimeFiles(root: string, dir = root): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.name.includes("\\")) throw new Error(`unsafe filename in extension directory: ${e.name}`);
    if (dir === root && EXCLUDED_ROOT_FILES.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) throw new Error(`symlinks are not allowed in extension package: ${relative(root, full)}`);
    if (e.isDirectory()) out.push(...(await walkRuntimeFiles(root, full)));
    else if (e.isFile()) out.push(full);
    else throw new Error(`unsupported entry in extension directory: ${relative(root, full)}`);
  }
  return out;
}

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function normalizeFsPath(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

async function resolveRealExistingPrefix(p: string): Promise<string> {
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : sep.length)));
    cur = parent;
  }
  const base = existsSync(cur) ? await realpath(cur) : cur;
  return tail.length ? join(base, ...tail) : base;
}

/**
 * Prepares the store manifest (without `key`) and writes a deterministic Chrome Web Store zip.
 * When `outPath` is omitted, writes `dist/tape-capture-<version>.zip` under the repo root.
 */
export async function packExtension(
  srcDir: string = DEFAULT_EXTENSION_SRC,
  outPath?: string,
  options: PackOptions = {},
): Promise<PackResult> {
  const resolvedSrc = await realpath(resolve(srcDir));
  const manifestPath = join(resolvedSrc, "manifest.json");
  const manifestStat = await lstat(manifestPath);
  if (!manifestStat.isFile()) throw new Error("manifest.json must be a regular file");
  const manifestRaw = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;

  if (manifest.manifest_version !== 3) throw new Error(`expected manifest_version 3, got ${manifest.manifest_version}`);
  if (typeof manifest.name !== "string" || !manifest.name.trim() || manifest.name.length > MAX_NAME_LENGTH) {
    throw new Error(`manifest.name must be 1–${MAX_NAME_LENGTH} characters`);
  }
  if (typeof manifest.description !== "string" || !manifest.description.trim() || manifest.description.length > MAX_DESCRIPTION_LENGTH) {
    throw new Error(`manifest.description must be 1–${MAX_DESCRIPTION_LENGTH} characters`);
  }
  if (!isValidChromeVersion(manifest.version)) {
    throw new Error(`manifest.version "${String(manifest.version)}" is not a valid Chrome extension version`);
  }
  if ("update_url" in manifest) {
    throw new Error("Chrome Web Store packages must not include update_url in manifest.json");
  }

  const target = outPath ? resolve(outPath) : join(ROOT, "dist", `tape-capture-${manifest.version}.zip`);
  const realTarget = await resolveRealExistingPrefix(target);
  const normSrc = normalizeFsPath(resolvedSrc);
  const normTarget = normalizeFsPath(realTarget);
  if (normTarget === normSrc || normTarget.startsWith(normSrc + sep)) {
    throw new Error(`output path must not be inside the extension source directory: ${target}`);
  }

  // Strip `key` so the Chrome Web Store assigns its own public key and item ID on upload.
  const storeManifest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(manifest)) {
    if (k !== "key") storeManifest[k] = v;
  }
  const storeManifestBuf = Buffer.from(JSON.stringify(storeManifest, null, 2) + "\n", "utf8");

  const diskFiles = await walkRuntimeFiles(resolvedSrc);
  const byRel = new Map<string, Buffer>();
  for (const full of diskFiles) {
    const rel = relative(resolvedSrc, full).split(sep).join("/");
    if (!rel || rel.startsWith("..") || rel.includes("\\")) throw new Error(`unsafe archive entry path: ${rel}`);
    if (byRel.has(rel)) throw new Error(`duplicate archive entry path: ${rel}`);
    byRel.set(rel, rel === "manifest.json" ? storeManifestBuf : await readFile(full));
  }
  if (!byRel.has("manifest.json")) throw new Error("manifest.json missing from package entries");

  // Chrome Web Store guidelines ask for 16 px transparent padding on the packaged 128x128 icon.
  // Use the padded store icon when packing the repo's extension (or when explicitly configured).
  const icons = storeManifest.icons as Record<string, string> | undefined;
  const icon128Path = icons?.["128"];
  if (!icon128Path) throw new Error('manifest.json must declare a 128px icon under "icons.128"');
  const defaultSrcReal = existsSync(DEFAULT_EXTENSION_SRC) ? await realpath(DEFAULT_EXTENSION_SRC) : DEFAULT_EXTENSION_SRC;
  const storeIconOverride =
    options.storeIcon128Path !== undefined
      ? options.storeIcon128Path
      : normSrc === normalizeFsPath(defaultSrcReal) && existsSync(DEFAULT_STORE_ICON_128)
        ? DEFAULT_STORE_ICON_128
        : null;
  if (storeIconOverride && byRel.has(icon128Path)) {
    byRel.set(icon128Path, await readFile(storeIconOverride));
  }

  for (const ref of collectManifestFiles(storeManifest)) {
    if (!byRel.has(ref)) throw new Error(`manifest.json references missing file: ${ref}`);
  }

  const icon128 = byRel.get(icon128Path);
  const dims = icon128 ? pngDimensions(icon128) : null;
  if (!dims || dims.width !== 128 || dims.height !== 128) {
    throw new Error(`${icon128Path} must be a 128x128 PNG (got ${dims ? `${dims.width}x${dims.height}` : "invalid PNG"})`);
  }

  const entries: ZipEntry[] = [...byRel.entries()].map(([name, data]) => ({ name, data }));
  const zip = buildDeterministicZip(entries);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, zip);

  const sha256 = createHash("sha256").update(zip).digest("hex");
  return {
    outPath: target,
    version: manifest.version,
    files: entries.map((e) => e.name).sort(),
    bytes: zip.length,
    sha256,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await packExtension(DEFAULT_EXTENSION_SRC, process.argv[2]);
  console.log(`Packed ${result.outPath}`);
  console.log(`  version: ${result.version}`);
  console.log(`  files:   ${result.files.length} (${result.files.join(", ")})`);
  console.log(`  size:    ${result.bytes} bytes`);
  console.log(`  sha256:  ${result.sha256}`);
}
