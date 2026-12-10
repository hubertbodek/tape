// Push-to-talk dictation (#98): the app records the microphone into a short 16 kHz WAV, posts it to /api/dictate,
// and pastes the text this returns. Nothing becomes a recording, and the audio is deleted once transcribed.
//
// Whisper's large model takes about a second to load, which a 3 s dictation should not pay every time. When
// whisper-server is there (the release app ships it next to whisper-cli; Homebrew's whisper.cpp has it too), the
// first dictation starts it and later ones reuse the loaded model; it quits after a few idle minutes. Without it,
// or when it fails, whisper-cli does the work as it does for recordings.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { formatHotkey, hotkeyProblem, parseHotkey } from "./hotkey.ts";
import { findTool } from "./media.ts";
import { ollamaChat, runAppleHelper, type TitleOptions } from "./title.ts";
import { toPlainText, transcribeWav, whisperThreads } from "./transcribe.ts";
import type { DictationMode, DictationResult, DictationSettings } from "./types.ts";

export const DICTATION_MODES: readonly DictationMode[] = ["hold", "toggle"];
export const MAX_TERMS = 100;
export const MAX_TERM_LENGTH = 80;
/** About 17 minutes of 16 kHz mono 16-bit audio; a dictation is seconds long. */
export const MAX_DICTATION_BYTES = 32 * 1024 * 1024;
/** How long whisper-server keeps the model after the last dictation. */
export const DEFAULT_IDLE_MS = 5 * 60_000;
/** Whisper reads its prompt as the text before the audio, up to 224 tokens; a longer list is cut. */
const MAX_PROMPT_CHARS = 600;

export function dictationDefaults(): DictationSettings {
  return { enabled: true, hotkey: "ctrl-opt-space", mode: "hold", autoPaste: true, polish: false, vocabulary: [] };
}

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

/** Trimmed, single-line, deduplicated (ignoring case) terms, at most MAX_TERMS of them. */
function cleanTerms(list: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const term = item.replace(/\s+/g, " ").trim().slice(0, MAX_TERM_LENGTH).trim();
    if (!term || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    out.push(term);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

/** settings.json's `dictation`, read leniently: a field that is missing or invalid takes its default. */
export function parseDictation(raw: unknown): DictationSettings {
  const d = dictationDefaults();
  if (!raw || typeof raw !== "object") return d;
  const r = raw as Record<string, unknown>;
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : d.enabled,
    hotkey: typeof r.hotkey === "string" && !hotkeyProblem(r.hotkey) ? formatHotkey(parseHotkey(r.hotkey)!) : d.hotkey,
    mode: DICTATION_MODES.includes(r.mode as DictationMode) ? (r.mode as DictationMode) : d.mode,
    autoPaste: typeof r.autoPaste === "boolean" ? r.autoPaste : d.autoPaste,
    polish: typeof r.polish === "boolean" ? r.polish : d.polish,
    vocabulary: Array.isArray(r.vocabulary) ? cleanTerms(r.vocabulary) : d.vocabulary,
  };
}

/** Applies PUT /api/dictation. Throws (status 400) on a value Settings does not offer. */
export function applyDictationPatch(current: DictationSettings, body: unknown): DictationSettings {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("expected a JSON object");
  const p = body as Record<string, unknown>;
  const next: DictationSettings = { ...current, vocabulary: [...current.vocabulary] };
  for (const key of ["enabled", "autoPaste", "polish"] as const) {
    if (!(key in p)) continue;
    if (typeof p[key] !== "boolean") throw badRequest(`${key} must be true or false`);
    next[key] = p[key];
  }
  if ("hotkey" in p) {
    if (typeof p.hotkey !== "string") throw badRequest("hotkey must be a string");
    const problem = hotkeyProblem(p.hotkey);
    if (problem) throw badRequest(problem);
    next.hotkey = formatHotkey(parseHotkey(p.hotkey)!);
  }
  if ("mode" in p) {
    if (!DICTATION_MODES.includes(p.mode as DictationMode)) throw badRequest(`mode must be one of ${DICTATION_MODES.join(", ")}`);
    next.mode = p.mode as DictationMode;
  }
  if ("vocabulary" in p) {
    if (!Array.isArray(p.vocabulary) || p.vocabulary.some((t) => typeof t !== "string"))
      throw badRequest("vocabulary must be a list of strings");
    next.vocabulary = cleanTerms(p.vocabulary);
  }
  return next;
}

/** The custom vocabulary as Whisper's prompt: a comma-separated list it then spells the same way. */
export function vocabularyPrompt(terms: readonly string[]): string | undefined {
  let prompt = "";
  for (const term of terms) {
    const next = prompt ? `${prompt}, ${term}` : term;
    if (next.length > MAX_PROMPT_CHARS) break;
    prompt = next;
  }
  return prompt ? `${prompt}.` : undefined;
}

/**
 * Whisper writes these for silence, music and noise, and subtitle credits it learned from films. Only known markers go:
 * "items[0]" or "[skip ci]" is speech.
 */
const NON_SPEECH =
  /(?<![\p{L}\p{N}_)\]])\[\s*(?:blank_audio|(?:\p{L}+\s+){0,2}(?:music|muzyka|silence|cisza|applause|laughter|noise|inaudible|sound|typing)(?:\s+\p{L}+){0,2})[\s.]*\]|\((?:music|muzyka|silence|cisza|applause|laughter|noise)[^)]*\)|(?<![\p{L}\p{N}_)\]*/])\*\p{L}[\p{L}\s]*\*(?![\p{L}\p{N}_/*]|\.[\p{L}\p{N}])/giu;
const CREDITS = /^(?:napisy (?:stworzone|wykonane)|subtitles by|transcribed by)\b.*$/iu;

/** Whisper's text as one clean line: non-speech markers and subtitle credits dropped, spaces collapsed. */
export function cleanWhisperText(raw: string): string {
  const text = raw.replace(NON_SPEECH, " ").replace(/\s+/g, " ").trim();
  return CREDITS.test(text) ? "" : text;
}

/** Hesitations in English and Polish ("um", "uh", "hmm", "yyy", "eee"), never a real word. */
const HESITATION = "(?:u+h+m*|u+m+|e+r+m+|h+m+|y{2,}|e{3,}|m{3,}|y+h+m+)";
const FILLER = new RegExp(`(^|[\\s,;])${HESITATION}(?=[\\s,.;:!?…]|$)`, "giu");
/** One that starts a sentence: the next word takes its capital. */
const OPENING_FILLER = new RegExp(`(^|[.!?…]\\s+)${HESITATION}[\\s,.;:!?…]+(?=\\p{L})(\\p{L})`, "giu");

/** The no-model cleanup: drops hesitations and tidies the commas and spaces they leave. */
export function stripFillers(text: string): string {
  let s = text;
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(OPENING_FILLER, (_, before: string, letter: string) => before + letter.toLocaleUpperCase())
      .replace(FILLER, "$1");
    if (next === s) break;
    s = next;
  }
  s = s
    .replace(/\s+([,.;:!?…])/g, "$1")
    .replace(/([,;])(?:\s*[,;])+/g, "$1")
    .replace(/^[\s,;:.!?…]+/, "")
    .replace(/[\s,;]+([.!?…])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s[0]!.toLocaleUpperCase() + s.slice(1) : s;
}

export const POLISH_INSTRUCTIONS = [
  "You clean up dictated text before it is pasted into a chat, a code review or a prompt.",
  "Rules:",
  '- Remove hesitations and filler words ("um", "uh", "like" used as filler; Polish "yyy", "eee", "no więc" used as filler).',
  '- When the speaker corrects themselves ("at 5, no, at 6"), keep only the correction.',
  "- Fix punctuation and capitalization. Split run-on sentences.",
  "- Keep the speaker's language, words and meaning. Never translate, summarize, answer, or add anything.",
  "- Keep code, file names, commands, URLs, product names and technical terms exactly as spoken, including English terms inside Polish speech.",
  "- Output ONLY the cleaned text.",
].join("\n");

export function polishPrompt(text: string, vocabulary: readonly string[]): string {
  const terms = vocabulary.length ? `Spell these terms exactly: ${vocabulary.join(", ")}\n\n` : "";
  return `${terms}Dictated text:\n${text}`;
}

/** Filler a cleanup may drop besides hesitations, as phrases and as single words. */
const FILLER_PHRASES = /\b(?:you know|i mean|kind of|sort of|no więc|w sensie)\b/giu;
const FILLER_WORDS = new Set([
  "like",
  "so",
  "well",
  "basically",
  "actually",
  "just",
  "literally",
  "okay",
  "ok",
  "right",
  "więc",
  "jakby",
  "znaczy",
  "generalnie",
  "tak",
]);
/**
 * A self-correction ("at 5, no, at 6"): the words it takes back may go too. A bare word counts only set apart by pauses
 * with more speech after, so "to nie działa", "no tests", "if the answer is no, …", "the answer is no." and
 * "jeśli nie, …" are not one.
 */
const CORRECTION =
  /(?:(?:^|[,.;:!?…]\s*)(?:no|nope|sorry|actually|wait|nie)(?=[,.;:!?…]+\s*[\p{L}\p{N}])|(?:^|[\s,.;])(?:i mean|scratch that|or rather|znaczy|przepraszam|a raczej)(?=[\s,.;:!?…]|$))/iu;
const CORRECTIONS = new RegExp(CORRECTION.source, "giu");
const IS_HESITATION = new RegExp(`^${HESITATION}$`, "iu");

const words = (text: string): string[] =>
  text
    .toLocaleLowerCase()
    .replace(/’/g, "'")
    .match(/[\p{L}\p{N}]+(?:'\p{L}+)*/gu) ?? [];

/** Spoken numbers a cleanup may write in digits ("six" → "6"), English and Polish. */
const NUMBER_WORDS = new Map<string, number>(
  [
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty",
    "zero jeden dwa trzy cztery pięć sześć siedem osiem dziewięć dziesięć jedenaście dwanaście trzynaście czternaście piętnaście szesnaście siedemnaście osiemnaście dziewiętnaście dwadzieścia",
  ].flatMap((list) => list.split(" ").map((w, n) => [w, n] as const)),
);

/**
 * How many of the speaker's words the cleanup lost: words of the input, past hesitations and filler, that the reply no
 * longer has. A term from the vocabulary in the reply stands in for the word Whisper misspelled.
 */
function droppedWords(reply: string, input: string, vocabulary: readonly string[], spoken = input): number {
  const kept = new Map<string, number>();
  for (const w of words(reply)) kept.set(w, (kept.get(w) ?? 0) + 1);
  const missing: string[] = [];
  for (const w of words(input.replace(FILLER_PHRASES, " "))) {
    if (IS_HESITATION.test(w) || FILLER_WORDS.has(w)) continue;
    const left = kept.get(w) ?? 0;
    if (left > 0) kept.set(w, left - 1);
    else missing.push(w);
  }
  // A number in digits stands in only for the same number spoken ("six" → "6", never "fifteen" → "50").
  for (const [w, c] of kept) {
    if (!/^\d+$/.test(w)) continue;
    for (let i = 0; i < c; i++) {
      const at = missing.findIndex((m) => NUMBER_WORDS.get(m) === Number(w));
      if (at >= 0) missing.splice(at, 1);
    }
  }
  // Only a term the speaker's text did not already have can stand in for a misspelled word.
  const heard = new Set(words(spoken));
  const terms = new Set(vocabulary.flatMap(words).filter((w) => !heard.has(w)));
  const respelled = [...kept].reduce((n, [w, c]) => n + (terms.has(w) ? c : 0), 0);
  return Math.max(0, missing.length - respelled);
}

/**
 * The model's reply as the cleaned text, or null when it did something other than clean up: answered, added,
 * translated, or dropped the speaker's words (a small model sometimes treats "please ask X to…" as meant for it).
 */
export function sanitizePolish(reply: string, input: string, vocabulary: readonly string[] = []): string | null {
  let s = reply
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```[a-z]*\n?|\n?```$/g, "")
    .trim()
    .replace(/^(?:cleaned(?: up)?(?: text)?|corrected text|text|output|tekst)\s*:\s*/i, "")
    .trim();
  for (const [open, close] of [
    ['"', '"'],
    ["“", "”"],
    ["„", "”"],
  ] as const) {
    if (s.length > 2 && s.startsWith(open) && s.endsWith(close) && !input.trim().startsWith(open)) s = s.slice(1, -1).trim();
  }
  if (!s) return null;
  if (s.length > input.length * 1.3 + 20) return null;
  if (input.length > 20 && s.length < input.length * 0.4) return null;
  // Only a self-correction takes words back, and only those before it in its own sentence: every other word stays (a
  // number may turn into digits). So "…, no, do not restart it" cannot lose its "not", nor "Do not push. Wait, …" its
  // first sentence. A reply refused here is not lost: the filler rules clean the text instead.
  const last = [...input.matchAll(CORRECTIONS)].at(-1);
  let keep = input;
  if (last) {
    const before = input.slice(0, last.index);
    // A marker after a full stop opens a new sentence and takes nothing back; "..." is a pause, not a full stop.
    const opens = /^[.!?]/.test(last[0]) && !before.endsWith(".");
    const sentence = opens ? before.length : ([...before.matchAll(/(?<!\.)[.!?]\s+/g)].map((m) => m.index + m[0].length).at(-1) ?? 0);
    keep = `${before.slice(0, sentence)} ${input.slice(last.index + last[0].length)}`;
  }
  if (droppedWords(s, keep, vocabulary, input) > 0) return null;
  return s;
}

/** Cleans up a dictation with the local model that titles recordings: Apple's on-device model, then Ollama, then rules. */
export async function polishDictation(
  text: string,
  vocabulary: readonly string[],
  opts: TitleOptions = {},
): Promise<{ text: string; source: "apple" | "ollama" | "rules" }> {
  const prompt = polishPrompt(text, vocabulary);
  // An older Tape.app without --polish-dictation sees --generate-title and prints a title (refused below) instead of
  // launching a second menu bar app.
  const apple = await runAppleHelper(["--generate-title", "--polish-dictation"], prompt, opts, 8_000);
  const fromApple = apple && sanitizePolish(apple, text, vocabulary);
  if (fromApple) return { text: fromApple, source: "apple" };
  const reply = await ollamaChat(POLISH_INSTRUCTIONS, prompt, opts, {
    numPredict: Math.min(1024, Math.ceil(text.length / 2) + 64),
    temperature: 0,
    timeoutMs: 10_000,
  });
  const fromOllama = reply && sanitizePolish(reply, text, vocabulary);
  if (fromOllama) return { text: fromOllama, source: "ollama" };
  return { text: stripFillers(text), source: "rules" };
}

export const isWav = (b: Buffer): boolean =>
  b.length >= 44 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE";

export interface TranscribeResult {
  text: string;
  engine: "server" | "cli";
}

export interface WhisperEngine {
  /** Which engine dictations use: the resident server when one is installed. */
  readonly kind: "server" | "cli";
  readonly idleMs: number;
  /** The server runs with the model loaded. */
  loaded(): boolean;
  /** Starts the server ahead of a dictation (the app calls it when the shortcut goes down). Never throws. */
  warm(): Promise<void>;
  transcribe(wav: string, opts?: { prompt?: string }): Promise<TranscribeResult>;
  close(): Promise<void>;
}

export interface WhisperEngineOptions {
  model: () => string;
  vad: () => string | null;
  /** whisper-server's path; null always uses whisper-cli. Default: whisperServerPath(). */
  server?: string | null;
  idleMs?: number;
  /** How long a start may take to load the model. */
  startTimeoutMs?: number;
  log?: (msg: string) => void;
}

/** whisper-server next to the other tools (TAPE_WHISPER_SERVER overrides; `off` turns it off), or null. */
export function whisperServerPath(): string | null {
  const env = process.env.TAPE_WHISPER_SERVER?.trim().toLowerCase();
  if (env === "off" || env === "0" || env === "false") return null;
  const path = findTool("whisper-server", "TAPE_WHISPER_SERVER");
  return path.startsWith("/") && existsSync(path) ? path : null;
}

/**
 * Runs the server and stops it when the daemon goes away, even when the daemon is killed: the shell waits on the
 * daemon's end of a pipe and stops the server once it closes, so a crash never leaves 1.6 GB of model loaded.
 */
const WATCHDOG = `exec 3<&0
"$@" </dev/null & c=$!
( read -r _ <&3; kill $c 2>/dev/null ) & r=$!
trap 'kill $c $r 2>/dev/null' EXIT HUP INT TERM
wait $c`;

interface Running {
  child: ChildProcess;
  dir: string;
  socket: string;
  /** A random path prefix: whatever reaches the socket must still know it (the server answers CORS with *). */
  base: string;
}

/** One HTTP request over the server's unix socket. */
function call(
  run: Running,
  method: string,
  path: string,
  body?: { data: Buffer; type: string },
  timeoutMs = 120_000,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: run.socket,
        method,
        path: `${run.base}${path}`,
        headers: body ? { "content-type": body.type, "content-length": body.data.length } : {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("whisper-server timed out")));
    req.on("error", reject);
    req.end(body?.data);
  });
}

function multipart(fields: Record<string, string>, file: { name: string; data: Buffer }): { data: Buffer; type: string } {
  const boundary = `----tape${randomBytes(12).toString("hex")}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: audio/wav\r\n\r\n`),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { data: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

/** A folder for the socket: macOS limits its path to 104 bytes, which a long TMPDIR can pass. */
async function socketDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tape-ws-"));
  if (join(dir, "whisper.sock").length < 100) return dir;
  await rm(dir, { recursive: true, force: true });
  return mkdtemp("/tmp/tape-ws-");
}

export function createWhisperEngine(opts: WhisperEngineOptions): WhisperEngine {
  const server = opts.server === undefined ? whisperServerPath() : opts.server;
  const idleMs = opts.idleMs ?? Number(process.env.TAPE_DICTATION_IDLE_MS ?? DEFAULT_IDLE_MS);
  const log = opts.log ?? (() => {});
  let running: Running | null = null;
  let starting: Promise<Running> | null = null;
  let idleTimer: NodeJS.Timeout | undefined;
  let busy = 0;
  /** Starts that failed in a row; after two, dictations use whisper-cli until the daemon restarts. */
  let failures = 0;
  let closed = false;

  function stop(run: Running | null = running) {
    if (!run) return;
    if (running === run) running = null;
    run.child.stdin?.end();
    run.child.kill("SIGTERM");
    void rm(run.dir, { recursive: true, force: true });
  }

  function touch() {
    clearTimeout(idleTimer);
    if (busy > 0 || !running) return;
    idleTimer = setTimeout(() => {
      if (busy > 0) return;
      log("dictation: whisper-server idle, unloading the model");
      stop();
    }, idleMs);
    idleTimer.unref();
  }

  async function start(path: string): Promise<Running> {
    const model = opts.model();
    if (!existsSync(model)) throw Object.assign(new Error("The transcription model is not downloaded yet (Tape → Setup)"), { status: 503 });
    const dir = await socketDir();
    const socket = join(dir, "whisper.sock");
    const base = `/${randomBytes(16).toString("hex")}`;
    const args = ["-m", model, "--host", socket, "--request-path", base, "-l", process.env.TAPE_LANGUAGE ?? "auto"];
    args.push("-t", String(whisperThreads()));
    const vad = opts.vad();
    if (vad) args.push("--vad", "-vm", vad);
    const child = spawn("/bin/sh", ["-c", WATCHDOG, "whisper-server", path, ...args], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const run: Running = { child, dir, socket, base };
    let exited = false;
    child.on("exit", () => {
      exited = true;
      if (running === run) running = null;
      void rm(dir, { recursive: true, force: true });
    });
    child.on("error", () => (exited = true));
    const started = Date.now();
    const deadline = started + (opts.startTimeoutMs ?? 60_000);
    while (Date.now() < deadline) {
      if (exited) throw new Error(`whisper-server exited: ${stderr.trim().split("\n").slice(-2).join(" | ")}`);
      if (closed) break;
      const health = await call(run, "GET", "/health", undefined, 2_000).catch(() => null);
      if (health?.status === 200) {
        log(`dictation: whisper-server loaded the model in ${Date.now() - started} ms`);
        return run;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    stop(run);
    throw new Error(closed ? "the daemon is shutting down" : "whisper-server did not load the model in time");
  }

  function ensure(path: string): Promise<Running> {
    if (running) return Promise.resolve(running);
    if (!starting) {
      starting = start(path)
        .then((run) => {
          running = run;
          failures = 0;
          return run;
        })
        .catch((err: Error & { status?: number }) => {
          // A model still downloading is not the server failing: it would otherwise turn the server off for good.
          if (err.status !== 503) failures++;
          throw err;
        })
        .finally(() => (starting = null));
    }
    return starting;
  }

  const useServer = () => !!server && failures < 2 && !closed;

  return {
    kind: server ? "server" : "cli",
    idleMs,
    loaded: () => !!running,
    async warm() {
      if (!useServer()) return;
      busy++;
      try {
        await ensure(server!);
      } catch (err) {
        log(`dictation: whisper-server did not start: ${(err as Error).message}`);
      } finally {
        busy--;
        touch();
      }
    },
    async transcribe(wav, { prompt } = {}) {
      if (useServer()) {
        busy++;
        try {
          const run = await ensure(server!);
          const fields: Record<string, string> = { response_format: "json" };
          if (prompt) fields.prompt = prompt;
          const res = await call(run, "POST", "/inference", multipart(fields, { name: basename(wav), data: await readFile(wav) }));
          if (res.status !== 200) throw new Error(`whisper-server answered ${res.status}: ${res.text.slice(0, 200)}`);
          const body = JSON.parse(res.text) as {
            text?: unknown;
            error?: unknown;
          };
          if (typeof body.text !== "string") throw new Error(`whisper-server: ${String(body.error ?? "no text in its answer")}`);
          return { text: body.text, engine: "server" };
        } catch (err) {
          if ((err as { status?: number }).status === 503) throw err;
          log(`dictation: whisper-server failed (${(err as Error).message}); using whisper-cli`);
          stop();
        } finally {
          busy--;
          touch();
        }
      }
      const model = opts.model();
      if (!existsSync(model))
        throw Object.assign(new Error("The transcription model is not downloaded yet (Tape → Setup)"), { status: 503 });
      const result = await transcribeWav(wav, { model, vad: opts.vad(), prompt });
      return { text: toPlainText(result.segments), engine: "cli" };
    },
    async close() {
      closed = true;
      clearTimeout(idleTimer);
      await starting?.catch(() => {});
      stop();
    },
  };
}

export interface DictateOptions {
  engine: WhisperEngine;
  settings: DictationSettings;
  /** The local model options titles use; the polish pass runs on the same engine. */
  title?: TitleOptions;
  /** Where the audio is written while it is transcribed (default: the system's temp folder). */
  tmpDir?: string;
}

/**
 * Transcribes one dictation and deletes its audio, whatever happens. The text is Whisper's, cleaned of non-speech
 * markers, and with `polish` on, cleaned up by the local model.
 */
export async function dictate(audio: Buffer, opts: DictateOptions): Promise<DictationResult> {
  if (!isWav(audio)) throw badRequest("expected a WAV file (16 kHz mono)");
  const dir = await mkdtemp(join(opts.tmpDir ?? tmpdir(), "tape-dictate-"));
  try {
    const wav = join(dir, "dictation.wav");
    await writeFile(wav, audio, { mode: 0o600 });
    const t0 = performance.now();
    const heard = await opts.engine.transcribe(wav, { prompt: vocabularyPrompt(opts.settings.vocabulary) });
    // The audio is not needed past this point.
    await rm(dir, { recursive: true, force: true });
    const t1 = performance.now();
    const raw = cleanWhisperText(heard.text);
    let text = raw;
    let polished: DictationResult["polished"] = null;
    if (opts.settings.polish && raw) {
      const p = await polishDictation(raw, opts.settings.vocabulary, opts.title);
      text = p.text;
      polished = p.source;
    }
    return {
      text,
      raw,
      polished,
      engine: heard.engine,
      autoPaste: opts.settings.autoPaste,
      ms: { transcribe: Math.round(t1 - t0), polish: Math.round(performance.now() - t1) },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
