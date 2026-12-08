import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { vttTime } from "./format.ts";
import { extractAudio, findTool, run } from "./media.ts";
import { tapeHome } from "./store.ts";
import type { TranscriptSegment } from "./types.ts";

export const DEFAULT_MODEL = "ggml-large-v3-turbo.bin";
export const VAD_MODEL = "ggml-silero-v5.1.2.bin";

/** TAPE_WHISPER_MODEL, else the models folder of TAPE_HOME, else of the default home (shared by test homes). */
export function modelPath(): string {
  if (process.env.TAPE_WHISPER_MODEL) return process.env.TAPE_WHISPER_MODEL;
  const own = join(tapeHome(), "models", DEFAULT_MODEL);
  if (existsSync(own)) return own;
  return join(homedir(), "Library", "Application Support", "Tape", "models", DEFAULT_MODEL);
}

/** Silero VAD next to the whisper model. With it, segments start and end where speech does. */
export function vadModelPath(model = modelPath()): string | null {
  if (process.env.TAPE_VAD_MODEL) return process.env.TAPE_VAD_MODEL;
  const p = join(model, "..", VAD_MODEL);
  return existsSync(p) ? p : null;
}

export interface TranscriptResult {
  segments: TranscriptSegment[];
  language?: string;
  model: string;
}

interface WhisperJson {
  result?: { language?: string };
  transcription?: Array<{ offsets: { from: number; to: number }; text: string }>;
}

export function parseWhisperJson(json: WhisperJson): { segments: TranscriptSegment[]; language?: string } {
  const segments = (json.transcription ?? [])
    .map((s) => ({ startMs: s.offsets.from, endMs: s.offsets.to, text: s.text.trim() }))
    // whisper emits these for silence or music; they are not speech.
    .filter((s) => s.text && !/^\[(BLANK_AUDIO|MUSIC|SILENCE|.*muzyka.*)\]$/i.test(s.text) && !/^\(.*\)$/.test(s.text));
  return { segments, language: json.result?.language };
}

export interface WhisperOptions {
  language?: string;
  model?: string;
  vad?: string | null;
  prompt?: string;
}

/** Threads for whisper.cpp: most cores, leaving two for the rest of the Mac. */
export const whisperThreads = (): number => Math.max(2, Math.min(8, cpus().length - 2));

/**
 * Runs whisper.cpp locally on the video's audio track. Nothing leaves the machine.
 * language: "auto" lets whisper detect it (works for Polish with English terms mixed in).
 */
export async function transcribe(video: string, opts: WhisperOptions = {}): Promise<TranscriptResult> {
  const model = opts.model ?? modelPath();
  if (!existsSync(model)) throw new Error(`Whisper model not found at ${model}`);
  const dir = await mkdtemp(join(tmpdir(), "tape-whisper-"));
  try {
    const wav = join(dir, "audio.wav");
    await extractAudio(video, wav);
    return await transcribeWav(wav, { ...opts, model });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** whisper-cli on a 16 kHz mono WAV. Its JSON output goes next to the WAV, which the caller removes. */
export async function transcribeWav(wav: string, opts: WhisperOptions = {}): Promise<TranscriptResult> {
  const model = opts.model ?? modelPath();
  if (!existsSync(model)) throw new Error(`Whisper model not found at ${model}`);
  const prefix = join(dirname(wav), `${basename(wav, ".wav")}.out`);
  const args = [
    "-m",
    model,
    "-f",
    wav,
    "-l",
    opts.language ?? process.env.TAPE_LANGUAGE ?? "auto",
    "-t",
    String(whisperThreads()),
    // Phrase-sized segments (≤90 chars, split on words) so voiceover lines line up with frames.
    "-ml",
    "90",
    "-sow",
    "-oj",
    "-of",
    prefix,
    "-np",
  ];
  const vad = opts.vad !== undefined ? opts.vad : vadModelPath(model);
  if (vad) args.push("--vad", "-vm", vad);
  if (opts.prompt) args.push("--prompt", opts.prompt);
  try {
    await run(findTool("whisper-cli", "TAPE_WHISPER"), args, { timeoutMs: 30 * 60_000 });
    const parsed = parseWhisperJson(JSON.parse(await readFile(`${prefix}.json`, "utf8")) as WhisperJson);
    return { ...parsed, model: model.split("/").pop()! };
  } finally {
    await rm(`${prefix}.json`, { force: true });
  }
}

export function toVtt(segments: TranscriptSegment[]): string {
  const cues = segments.map((s, i) => `${i + 1}\n${vttTime(s.startMs)} --> ${vttTime(s.endMs)}\n${s.text}`);
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

export function toPlainText(segments: TranscriptSegment[]): string {
  return segments
    .map((s) => s.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function writeTranscript(dir: string, segments: TranscriptSegment[]): Promise<void> {
  await writeFile(join(dir, "transcript.json"), JSON.stringify(segments, null, 2));
  await writeFile(join(dir, "transcript.vtt"), toVtt(segments));
}
