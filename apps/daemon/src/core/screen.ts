// What was on screen: the moments the screen visibly changed (keyframes.json) and, inside Tape.app, the text
// Apple Vision reads in them (ocr.json). Everything stays on this Mac. OCR text is whatever the screen showed,
// so readers treat it as untrusted data, and it never goes into the title prompt (title.ts).
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE, ROOT } from "./layout.ts";
import { extractFrame, run, sampleFile, visualChanges } from "./media.ts";
import type { OcrBlock, OcrFrame } from "./types.ts";

/** Enough for four minutes of constant change; a longer stretch is thinned evenly. */
export const MAX_KEYFRAMES = 240;
/** Past this fraction of the screen a keyframe stays even when its text did not change (a picture, a layout change). */
const MAJOR_CHANGE = 0.01;
/** Images per `Tape --ocr` call: keeps each call's argv short and its timeout meaningful. */
const OCR_BATCH = 32;

export interface ScreenOptions {
  /** False skips OCR (keyframes are still found). Default: on, unless TAPE_OCR is 0/false/off/no. */
  ocr?: boolean;
  /** The `Tape` binary that knows `--ocr`; null for none. Default: see ocrHelper(). */
  helper?: string | null;
  /** Per `Tape --ocr` call. */
  ocrTimeoutMs?: number;
}

export interface ScreenIndex {
  keyframes: number[];
  /** One entry per keyframe; null when no OCR ran. */
  ocr: OcrFrame[] | null;
  tookMs: number;
  /** Why OCR did not run although a helper was there. */
  ocrError?: string;
}

/**
 * The binary that reads text (`Tape --ocr`, TextRecognizer.swift), or null. In order: TAPE_OCR_HELPER (empty = none);
 * TAPE_APP_BINARY, which Tape.app sets for the daemon it starts (Daemon.swift); the release bundle's own app binary.
 * A checkout daemon started any other way (tests, CI, verify-tape without TAPE_OCR_HELPER) runs no OCR: another
 * Tape build may not know `--ocr` and would start a second menu bar app instead.
 */
export function ocrHelper(explicit?: string | null): string | null {
  if (explicit === null) return null;
  const candidate =
    explicit ??
    (process.env.TAPE_OCR_HELPER !== undefined ? process.env.TAPE_OCR_HELPER : undefined) ??
    process.env.TAPE_APP_BINARY ??
    (RELEASE ? join(ROOT, "..", "MacOS", "Tape") : undefined);
  if (!candidate || process.platform !== "darwin") return null;
  return existsSync(candidate) ? candidate : null;
}

function ocrDisabled(opts: ScreenOptions): boolean {
  if (opts.ocr === false) return true;
  const env = process.env.TAPE_OCR?.trim().toLowerCase();
  return env === "0" || env === "false" || env === "off" || env === "no";
}

/** At most `max` items, evenly spread, always keeping the first. */
export function thin<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  if (max <= 1) return items.slice(0, Math.max(0, max));
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]!);
}

interface HelperResult {
  file: string;
  text?: string;
  blocks?: OcrBlock[];
  error?: string;
}

/**
 * Reads the text in image files with `helper --ocr`, in order; null for an image it could not read.
 * Rejects when the helper cannot run at all.
 */
export async function recognizeImages(
  files: string[],
  opts: { helper: string; timeoutMs?: number; languages?: string[] },
): Promise<Array<{ text: string; blocks: OcrBlock[] } | null>> {
  const out: Array<{ text: string; blocks: OcrBlock[] } | null> = [];
  for (let i = 0; i < files.length; i += OCR_BATCH) {
    const batch = files.slice(i, i + OCR_BATCH);
    const args = ["--ocr", ...(opts.languages?.length ? ["--languages", opts.languages.join(",")] : []), "--", ...batch];
    const { stdout } = await run(opts.helper, args, {
      timeoutMs: opts.timeoutMs ?? 120_000,
    });
    const parsed = JSON.parse(stdout.toString("utf8")) as HelperResult[];
    if (!Array.isArray(parsed) || parsed.length !== batch.length) throw new Error("Tape --ocr returned an unexpected answer");
    for (const r of parsed) out.push(r.error || typeof r.text !== "string" ? null : { text: r.text, blocks: r.blocks ?? [] });
  }
  return out;
}

/** The text on screen at each of `times` (ms). For callers that already know their moments, e.g. redaction. */
export async function ocrAt(
  video: string,
  times: number[],
  opts: { helper: string; durationMs?: number; timeoutMs?: number },
): Promise<OcrFrame[]> {
  const dir = await mkdtemp(join(tmpdir(), "tape-ocr-"));
  try {
    const files: string[] = [];
    for (const ms of times) {
      const file = join(dir, `${ms}.jpg`);
      await writeFile(
        file,
        await extractFrame(video, ms, {
          size: "full",
          durationMs: opts.durationMs,
          quality: 3,
        }),
      );
      files.push(file);
    }
    const pages = await recognizeImages(files, opts);
    return times.map((ms, i) => ({
      ms,
      text: pages[i]?.text ?? "",
      blocks: pages[i]?.blocks ?? [],
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

const WORD_RE = /[\p{L}\p{N}]{3,}/gu;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const NOISE_ONLY_RE = /^[\W\d:.,/%•·°*<>+=-]+$/;
const STOP_TIMER_RE = /^[•·.\s]*stop\s+\d+[:.]\s*\d+/i;

const norm = (s: string) => s.toLowerCase().replace(NON_ALNUM_RE, "");

function trigrams(s: string): Set<string> {
  const n = norm(s);
  if (n.length < 3) return n ? new Set([n]) : new Set();
  const out = new Set<string>();
  for (let i = 0; i <= n.length - 3; i++) out.add(n.slice(i, i + 3));
  return out;
}

function wordsOf(lines: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const l of lines) {
    for (const m of l.toLowerCase().matchAll(WORD_RE)) out.add(m[0]!);
  }
  return out;
}

function isNoiseLine(line: string): boolean {
  const t = line.trim();
  if (norm(t).length < 3) return true;
  if (NOISE_ONLY_RE.test(t) || STOP_TIMER_RE.test(t)) return true;
  return false;
}

/**
 * OCR lines of a frame, excluding the macOS menu bar band (top 2.5% of a full-display capture, where
 * Tape's own recording timer ticks every second and Vision jitters on menu titles).
 */
export function bodyLines(frame: Pick<OcrFrame, "text"> & { blocks?: OcrBlock[] }): string[] {
  const blocks = frame.blocks;
  if (blocks?.length) {
    const hasMenuBar = blocks.some((b) => b.box.y < 0.02 && b.box.y + b.box.h < 0.032);
    const yCut = hasMenuBar ? 0.025 : 0;
    return blocks
      .filter((b) => b.box.y >= yCut)
      .map((b) => b.text.trim())
      .filter(Boolean);
  }
  return frame.text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Lines in `curr` that are genuinely new vs `prev` (not OCR jitter, not noise, not re-grouped words already on screen). */
export function freshScreenLines(curr: readonly string[], prev: readonly string[]): string[] {
  const prevExact = new Set(prev);
  const prevInfo = prev.map((pl) => ({ n: norm(pl), t: trigrams(pl) })).filter((p) => p.n.length > 0);
  const prevWords = wordsOf(prev);
  const out: string[] = [];
  for (const line of curr) {
    if (prevExact.has(line) || isNoiseLine(line)) continue;
    const nl = norm(line);
    const tl = trigrams(line);
    if (!tl.size) continue;
    let matched = false;
    for (const p of prevInfo) {
      if ((nl.includes(p.n) || p.n.includes(nl)) && Math.min(nl.length, p.n.length) >= Math.max(nl.length, p.n.length) * 0.55) {
        matched = true;
        break;
      }
      let inter = 0;
      for (const g of tl) if (p.t.has(g)) inter++;
      if (inter / Math.max(tl.size, p.t.size) >= 0.45) {
        matched = true;
        break;
      }
    }
    if (matched) continue;
    // Vision often merges/splits a row of browser tabs into one line when a modal dims it: drop if most words were already on screen.
    const lineWords = [...line.toLowerCase().matchAll(WORD_RE)].map((m) => m[0]!);
    if (lineWords.length >= 3) {
      const seen = lineWords.filter((w) => prevWords.has(w)).length;
      if (seen / lineWords.length >= 0.65) continue;
    }
    out.push(line);
  }
  return out;
}

export interface ScreenChange {
  frame: OcrFrame;
  /** Lines in this frame that were not on screen at the previous kept change (empty for the first frame). */
  fresh: string[];
}

/**
 * Picks the OCR keyframes where the screen genuinely changed (a modal/tab/view switch, or clean new text
 * appended to a stable screen like a terminal error), dropping frames caused only by the macOS menu bar
 * timer or small Vision OCR jitter.
 */
export function significantScreenChanges(frames: readonly OcrFrame[]): ScreenChange[] {
  if (!frames.length) return [];
  const first = frames[0]!;
  let anchorLines = bodyLines(first);
  let anchorWords = wordsOf(anchorLines);
  const out: ScreenChange[] = [{ frame: first, fresh: [] }];

  for (let i = 1; i < frames.length; i++) {
    const f = frames[i]!;
    const lines = bodyLines(f);
    const words = wordsOf(lines);
    let shared = 0;
    for (const w of words) if (anchorWords.has(w)) shared++;
    const union = words.size + anchorWords.size - shared;
    const sim = union ? shared / union : 1;
    const fresh = freshScreenLines(lines, anchorLines);
    const lineSet = new Set(lines);
    const exactRetained = anchorLines.length ? anchorLines.filter((l) => lineSet.has(l)).length / anchorLines.length : 0;

    const isMajor = sim < 0.72 && fresh.length > 0;
    const isCleanAppend = fresh.length > 0 && exactRetained >= 0.9 && fresh.reduce((n, l) => n + norm(l).length, 0) >= 12;
    if (isMajor || isCleanAppend) {
      out.push({ frame: f, fresh });
      anchorLines = lines;
      anchorWords = words;
    }
  }
  return out;
}

/**
 * Drops keyframes whose body text stayed the same as the keyframe kept before them and whose picture barely
 * changed (a moving pointer, hover, or the macOS menu bar timer ticking). The first keyframe and large visual
 * changes always stay.
 */
export function dedupeByText<T extends { changed: number; text: string; blocks?: OcrBlock[] }>(frames: T[]): T[] {
  const kept: T[] = [];
  let prevLines: string[] = [];
  let prevWords = new Set<string>();
  for (const f of frames) {
    const lines = bodyLines(f);
    const words = wordsOf(lines);
    const prev = kept[kept.length - 1];
    if (prev && f.changed < MAJOR_CHANGE) {
      if (sameText(prevLines.join(" "), lines.join(" "))) continue;
      if (prevWords.size >= 8 && words.size >= 8) {
        let shared = 0;
        for (const w of words) if (prevWords.has(w)) shared++;
        const sim = shared / (words.size + prevWords.size - shared);
        if (sim >= 0.85 && freshScreenLines(lines, prevLines).length === 0) continue;
      }
    }
    kept.push(f);
    prevLines = lines;
    prevWords = words;
  }
  return kept;
}

/** Keyframes of the whole video, and their text when an OCR helper is there. Decodes the video once. */
export async function indexScreen(video: string, durationMs: number, opts: ScreenOptions = {}): Promise<ScreenIndex> {
  const started = Date.now();
  const helper = ocrDisabled(opts) ? null : ocrHelper(opts.helper);
  const dir = helper ? await mkdtemp(join(tmpdir(), "tape-screen-")) : undefined;
  try {
    const sampled = thin(await visualChanges(video, durationMs, { framesDir: dir }), MAX_KEYFRAMES);
    const keyframes = sampled.map((k) => k.ms);
    if (!helper || !dir) return { keyframes, ocr: null, tookMs: Date.now() - started };
    let pages: Awaited<ReturnType<typeof recognizeImages>>;
    try {
      pages = await recognizeImages(
        keyframes.map((ms) => join(dir, sampleFile(ms))),
        { helper, timeoutMs: opts.ocrTimeoutMs },
      );
    } catch (err) {
      return {
        keyframes,
        ocr: null,
        tookMs: Date.now() - started,
        ocrError: (err as Error).message.slice(0, 300),
      };
    }
    const frames = sampled.map((k, i) => ({
      ms: k.ms,
      changed: k.changed,
      text: pages[i]?.text ?? "",
      blocks: pages[i]?.blocks ?? [],
    }));
    const ocr = dedupeByText(frames).map(({ ms, text, blocks }) => ({
      ms,
      text,
      blocks,
    }));
    return {
      keyframes: ocr.map((f) => f.ms),
      ocr,
      tookMs: Date.now() - started,
    };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
