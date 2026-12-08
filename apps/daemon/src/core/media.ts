import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BIN_DIR } from "./layout.ts";
import type { OcrBox } from "./types.ts";

const EXTRA_PATHS = ["/opt/homebrew/bin", "/usr/local/bin"];

/**
 * The tool's path: `envVar` when set, else the release app's own copy (Contents/Helpers, whatever
 * PATH the daemon or an agent's MCP server got), else the first on PATH, else Homebrew's.
 */
export function findTool(name: string, envVar?: string, bundled = BIN_DIR): string {
  const fromEnv = envVar ? process.env[envVar] : undefined;
  if (fromEnv) return fromEnv;
  for (const dir of [bundled, ...(process.env.PATH ?? "").split(":"), ...EXTRA_PATHS]) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  return name;
}

export interface RunResult {
  stdout: Buffer;
  stderr: string;
}

export function run(cmd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : undefined;
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      if (err.length > 64_000) err = err.slice(-32_000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} could not start: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout: Buffer.concat(out), stderr: err });
      else
        reject(
          new Error(
            `${cmd} ${args.slice(0, 6).join(" ")} … exited with ${code ?? signal}: ${err.trim().split("\n").slice(-4).join(" | ")}`,
          ),
        );
    });
  });
}

const ffmpeg = () => findTool("ffmpeg", "TAPE_FFMPEG");
const ffprobe = () => findTool("ffprobe", "TAPE_FFPROBE");

export interface ProbeResult {
  durationMs: number;
  width?: number;
  height?: number;
  hasAudio: boolean;
}

export async function probe(file: string): Promise<ProbeResult> {
  const { stdout } = await run(ffprobe(), ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  const info = JSON.parse(stdout.toString()) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type: string; width?: number; height?: number; duration?: string }>;
  };
  const video = info.streams?.find((s) => s.codec_type === "video");
  const seconds = Number(info.format?.duration ?? video?.duration ?? 0);
  return {
    durationMs: Math.round(seconds * 1000),
    width: video?.width,
    height: video?.height,
    hasAudio: !!info.streams?.some((s) => s.codec_type === "audio"),
  };
}

export type FrameSize = "small" | "medium" | "large" | "full";
const HEIGHTS: Record<Exclude<FrameSize, "full">, number> = { small: 360, medium: 720, large: 1080 };

/** Relative crop: 0..1 fractions of the frame. {x:0.5,y:0,w:0.5,h:0.5} = top-right quarter. */
export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

function cropFilter(r: Region): string {
  const c = (v: number) => Math.min(1, Math.max(0, v));
  const x = c(r.x),
    y = c(r.y);
  const w = Math.min(c(r.w), 1 - x),
    h = Math.min(c(r.h), 1 - y);
  if (w <= 0 || h <= 0) throw new Error("region must have positive width and height inside the frame");
  // Keep even dimensions so the JPEG encoder and scaler stay happy.
  return `crop=trunc(iw*${w}/2)*2:trunc(ih*${h}/2)*2:trunc(iw*${x}):trunc(ih*${y})`;
}

/** Solid black boxes over the full frame (0..1 fractions), drawn before any crop or scale: what redaction hides. */
export function maskFilter(boxes: readonly OcrBox[]): string | null {
  const f = (v: number) => Math.min(1, Math.max(0, v)).toFixed(4);
  const drawn = boxes
    .filter((b) => b.w > 0 && b.h > 0)
    .map((b) => `drawbox=x=floor(iw*${f(b.x)}):y=floor(ih*${f(b.y)}):w=ceil(iw*${f(b.w)}):h=ceil(ih*${f(b.h)}):color=black:t=fill`);
  return drawn.length ? drawn.join(",") : null;
}

function scaleFilter(size: FrameSize, region?: Region): string | null {
  if (size === "full") return null;
  const h = HEIGHTS[size];
  // A crop is already a zoom: only shrink it if it is taller than the target, never upscale.
  return region ? `scale=-2:'min(${h},ih)'` : `scale=-2:${h}`;
}

/** One JPEG at `ms` into the video. Seeks past the end clamp to the last frame. `masks` are filled black first. */
export async function extractFrame(
  video: string,
  ms: number,
  opts: { size?: FrameSize; region?: Region; durationMs?: number; quality?: number; masks?: readonly OcrBox[] } = {},
): Promise<Buffer> {
  const max = opts.durationMs !== undefined ? Math.max(0, opts.durationMs - 50) : undefined;
  const at = Math.max(0, max !== undefined ? Math.min(ms, max) : ms);
  const filters = [
    opts.masks ? maskFilter(opts.masks) : null,
    opts.region ? cropFilter(opts.region) : null,
    scaleFilter(opts.size ?? "medium", opts.region),
  ].filter(Boolean);
  const args = ["-v", "error", "-ss", (at / 1000).toFixed(3), "-i", video, "-frames:v", "1"];
  if (filters.length) args.push("-vf", filters.join(","));
  args.push("-q:v", String(opts.quality ?? 4), "-f", "image2pipe", "-vcodec", "mjpeg", "-");
  const { stdout } = await run(ffmpeg(), args, { timeoutMs: 30_000 });
  if (stdout.length === 0 && at > 0) {
    // Seeking right at the end of a variable-frame-rate screen recording can land past the last frame.
    return extractFrame(video, Math.max(0, at - 500), { ...opts, durationMs: undefined });
  }
  if (stdout.length === 0) throw new Error(`No frame at ${ms} ms`);
  return stdout;
}

export function evenlySpaced(count: number, fromMs: number, toMs: number): number[] {
  if (count <= 1) return [Math.round((fromMs + toMs) / 2)];
  const step = (toMs - fromMs) / (count - 1);
  return Array.from({ length: count }, (_, i) => Math.round(fromMs + i * step));
}

export const OVERVIEW_COLS = 4;
export const OVERVIEW_ROWS = 3;

/** The moments the overview grid shows, in reading order. */
export function overviewTimes(durationMs: number, cols = OVERVIEW_COLS, rows = OVERVIEW_ROWS): number[] {
  // Avoid the very first and last frame: they are usually the record button and the stop click.
  const margin = Math.min(500, durationMs / (cols * rows * 2));
  return evenlySpaced(cols * rows, margin, Math.max(margin, durationMs - margin));
}

/**
 * One image with `cols × rows` cells in reading order. Cell timestamps are returned
 * separately because this ffmpeg build has no text rendering. `masks` gives each cell's redaction boxes, drawn on
 * the cell's full frame before it is scaled and tiled.
 */
export async function overviewGrid(
  video: string,
  durationMs: number,
  opts: { cols?: number; rows?: number; cellHeight?: number; masks?: (ms: number) => readonly OcrBox[] } = {},
): Promise<{ image: Buffer; times: number[]; cols: number; rows: number }> {
  const cols = opts.cols ?? OVERVIEW_COLS;
  const rows = opts.rows ?? OVERVIEW_ROWS;
  const cellHeight = opts.cellHeight ?? 270;
  const times = overviewTimes(durationMs, cols, rows);
  const dir = await mkdtemp(join(tmpdir(), "tape-grid-"));
  try {
    const frames = await mapLimit(times, 4, (ms) =>
      extractFrame(video, ms, { durationMs, size: "full", quality: 3, masks: opts.masks?.(ms) }).then((buf) => ({ ms, buf })),
    );
    for (const [i, f] of frames.entries()) await writeFile(join(dir, `f${String(i).padStart(3, "0")}.jpg`), f.buf);
    const out = join(dir, "grid.jpg");
    await run(
      ffmpeg(),
      [
        "-v",
        "error",
        "-framerate",
        "1",
        "-i",
        join(dir, "f%03d.jpg"),
        "-vf",
        `scale=-2:${cellHeight},pad=iw+8:ih+8:4:4:color=0x202020,tile=${cols}x${rows}`,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        out,
      ],
      { timeoutMs: 60_000 },
    );
    return { image: await readFile(out), times, cols, rows };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The small grayscale frame the change detector compares. Tuned on a 3024×1890 terminal recording: a short new line of
 * 13 pt text (about 0.03% of the screen) still counts; a blinking cursor does not. A moving pointer does; OCR drops
 * those keyframes again when the text stayed the same (screen.ts).
 */
export const DIFF_WIDTH = 640;
export const DIFF_HEIGHT = 360;
/** A pixel counts as changed past this many gray levels (0..255): ignores compression noise and antialiasing. */
const PIXEL_DELTA = 24;
/** A frame is a keyframe once this fraction of pixels changed since the last keyframe: about one short line of text. */
export const CHANGED_FRACTION = 0.0002;
/** One sample a second: the most keyframes a stretch of constant change can produce. */
export const SAMPLE_MS = 1000;

/** The fraction of pixels that differ by more than PIXEL_DELTA between two same-size grayscale frames. */
export function changedFraction(a: Uint8Array, b: Uint8Array): number {
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > PIXEL_DELTA) changed++;
  return a.length ? changed / a.length : 0;
}

/**
 * Picks keyframes from a stream of samples: the first frame, then every frame that differs from the last keyframe
 * (not the previous sample), so slow change such as typing adds up until it counts.
 */
export class ChangeDetector {
  private last: Uint8Array | null = null;
  private readonly threshold: number;
  constructor(threshold = CHANGED_FRACTION) {
    this.threshold = threshold;
  }

  /** How much changed since the last keyframe when this sample is a new one (1 for the first), else null. */
  push(frame: Uint8Array): number | null {
    const changed = this.last ? changedFraction(this.last, frame) : 1;
    if (changed < this.threshold) return null;
    this.last = frame;
    return changed;
  }
}

/** The file name visualChanges gives the sample at `ms` in its framesDir. */
export function sampleFile(ms: number): string {
  return `f${String(Math.round(ms / SAMPLE_MS) + 1).padStart(5, "0")}.jpg`;
}

export interface Keyframe {
  ms: number;
  /** Fraction of the screen that changed since the previous keyframe; 1 for the first. */
  changed: number;
}

/**
 * One decode pass at one frame a second. Returns each keyframe (see ChangeDetector) within the video.
 * With `framesDir`, also writes every sample there at up to `maxHeight` (named by sampleFile) for OCR, so the
 * video is decoded once whatever reads the frames next.
 */
export async function visualChanges(
  video: string,
  durationMs: number,
  opts: {
    framesDir?: string;
    maxHeight?: number;
    threshold?: number;
    timeoutMs?: number;
  } = {},
): Promise<Keyframe[]> {
  const small = `fps=${1000 / SAMPLE_MS},scale=${DIFF_WIDTH}:${DIFF_HEIGHT}:flags=area,format=gray`;
  const args = ["-v", "error", "-i", video, "-an", "-sn"];
  if (opts.framesDir) {
    const h = opts.maxHeight ?? 1440;
    args.push(
      "-filter_complex",
      `[0:v]fps=${1000 / SAMPLE_MS},split=2[s][b];[s]${small.slice(small.indexOf(",") + 1)}[small];[b]scale=-2:'min(${h},ih)'[big]`,
      "-map",
      "[small]",
      "-f",
      "rawvideo",
      "pipe:1",
      "-map",
      "[big]",
      "-fps_mode",
      "passthrough",
      "-q:v",
      "3",
      join(opts.framesDir, "f%05d.jpg"),
    );
  } else {
    args.push("-vf", small, "-f", "rawvideo", "pipe:1");
  }
  const size = DIFF_WIDTH * DIFF_HEIGHT;
  const detector = new ChangeDetector(opts.threshold);
  const keyframes: Keyframe[] = [];
  const lastMs = Math.max(0, durationMs - 50);
  let index = 0;
  let pending: Buffer = Buffer.alloc(0);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpeg(), args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 10 * 60_000);
    child.stdout.on("data", (d: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, d]) : d;
      while (pending.length >= size) {
        // A copy: the detector keeps its last keyframe while the stream reuses its chunks.
        const frame = new Uint8Array(pending.subarray(0, size));
        pending = pending.subarray(size);
        const ms = index++ * SAMPLE_MS;
        const changed = ms <= lastMs ? detector.push(frame) : null;
        if (changed !== null) keyframes.push({ ms, changed });
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      err = (err + d.toString()).slice(-8000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg could not start: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg sampling exited with ${code ?? signal}: ${err.trim().split("\n").slice(-3).join(" | ")}`));
    });
  });
  return keyframes;
}

/** 16 kHz mono WAV, the input whisper.cpp expects. */
export async function extractAudio(video: string, outWav: string): Promise<void> {
  await run(ffmpeg(), ["-v", "error", "-y", "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", outWav], {
    timeoutMs: 10 * 60_000,
  });
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
