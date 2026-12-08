import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BIN_DIR } from "./layout.ts";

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

function scaleFilter(size: FrameSize, region?: Region): string | null {
  if (size === "full") return null;
  const h = HEIGHTS[size];
  // A crop is already a zoom: only shrink it if it is taller than the target, never upscale.
  return region ? `scale=-2:'min(${h},ih)'` : `scale=-2:${h}`;
}

/** What ffmpeg's last stderr lines say when the seek found no frame to encode. */
const PAST_LAST_FRAME = /Nothing was written into output file|Could not open encoder before EOF/;

/** One JPEG at `ms` into the video. Seeks past the end clamp to the last frame. */
export async function extractFrame(
  video: string,
  ms: number,
  opts: { size?: FrameSize; region?: Region; durationMs?: number; quality?: number } = {},
): Promise<Buffer> {
  const max = opts.durationMs !== undefined ? Math.max(0, opts.durationMs - 50) : undefined;
  const at = Math.max(0, max !== undefined ? Math.min(ms, max) : ms);
  const filters = [opts.region ? cropFilter(opts.region) : null, scaleFilter(opts.size ?? "medium", opts.region)].filter(Boolean);
  const args = ["-v", "error", "-ss", (at / 1000).toFixed(3), "-i", video, "-frames:v", "1"];
  if (filters.length) args.push("-vf", filters.join(","));
  args.push("-q:v", String(opts.quality ?? 4), "-f", "image2pipe", "-vcodec", "mjpeg", "-");
  let stdout: Buffer;
  try {
    ({ stdout } = await run(ffmpeg(), args, { timeoutMs: 30_000 }));
  } catch (err) {
    // ffmpeg 7+ exits with an error, not an empty output, when the seek lands past the last frame.
    if (at === 0 || !PAST_LAST_FRAME.test((err as Error).message)) throw err;
    stdout = Buffer.alloc(0);
  }
  if (stdout.length === 0 && at > 0) {
    // Seeking right at the end can land past the last frame: in a variable-frame-rate screen recording, or when the
    // audio runs longer than the video, since durationMs is the container's duration and covers both streams.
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

/**
 * One image with `cols × rows` cells in reading order. Cell timestamps are returned
 * separately because this ffmpeg build has no text rendering.
 */
export async function overviewGrid(
  video: string,
  durationMs: number,
  opts: { cols?: number; rows?: number; cellHeight?: number } = {},
): Promise<{ image: Buffer; times: number[]; cols: number; rows: number }> {
  const cols = opts.cols ?? 4;
  const rows = opts.rows ?? 3;
  const cellHeight = opts.cellHeight ?? 270;
  // Avoid the very first and last frame: they are usually the record button and the stop click.
  const margin = Math.min(500, durationMs / (cols * rows * 2));
  const times = evenlySpaced(cols * rows, margin, Math.max(margin, durationMs - margin));
  const dir = await mkdtemp(join(tmpdir(), "tape-grid-"));
  try {
    const frames = await mapLimit(times, 4, (ms) =>
      extractFrame(video, ms, { durationMs, size: "full", quality: 3 }).then((buf) => ({ ms, buf })),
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
