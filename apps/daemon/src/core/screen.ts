// What was on screen: the moments the screen visibly changed (keyframes.json) and, inside Tape.app, the text
// Apple Vision reads in them (ocr.json). Everything stays on this Mac. OCR text is whatever the screen showed,
// so readers treat it as untrusted data, and it never goes into the title prompt (title.ts).
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE, ROOT } from "./layout.ts";
import { extractFrame, mapLimit, run, sampleFile, visualChanges } from "./media.ts";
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

/** The OCR helper to use now, or null when there is none or TAPE_OCR turned OCR off. */
export function activeOcrHelper(opts: ScreenOptions = {}): string | null {
  return ocrDisabled(opts) ? null : ocrHelper(opts.helper);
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

/**
 * The text on screen at each of `times` (ms). For callers that already know their moments, e.g. redaction.
 * `failed` marks a frame the helper could not read (its text is empty, not known to be).
 */
export async function ocrAt(
  video: string,
  times: number[],
  opts: { helper: string; durationMs?: number; timeoutMs?: number },
): Promise<Array<OcrFrame & { failed?: true }>> {
  const dir = await mkdtemp(join(tmpdir(), "tape-ocr-"));
  try {
    const files = await mapLimit(times, 4, async (ms) => {
      const file = join(dir, `${ms}.jpg`);
      await writeFile(file, await extractFrame(video, ms, { size: "full", durationMs: opts.durationMs, quality: 3 }));
      return file;
    });
    const pages = await recognizeImages(files, opts);
    return times.map((ms, i) => ({
      ms,
      text: pages[i]?.text ?? "",
      blocks: pages[i]?.blocks ?? [],
      ...(!pages[i] && { failed: true as const }),
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/**
 * Drops keyframes whose text matches the keyframe kept before them and whose picture barely changed: a moving
 * pointer or a hover. The first keyframe and large visual changes always stay.
 */
export function dedupeByText<T extends { changed: number; text: string }>(frames: T[]): T[] {
  const kept: T[] = [];
  for (const f of frames) {
    const prev = kept[kept.length - 1];
    if (prev && f.changed < MAJOR_CHANGE && sameText(prev.text, f.text)) continue;
    kept.push(f);
  }
  return kept;
}

/** Keyframes of the whole video, and their text when an OCR helper is there. Decodes the video once. */
export async function indexScreen(video: string, durationMs: number, opts: ScreenOptions = {}): Promise<ScreenIndex> {
  const started = Date.now();
  const helper = activeOcrHelper(opts);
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
