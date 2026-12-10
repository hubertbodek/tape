import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { oneLine } from "./format.ts";
import { RELEASE, ROOT } from "./layout.ts";
import { isFailure } from "./query.ts";
import { toPlainText } from "./transcribe.ts";
import type { IndexedEvent, NetworkEvent, TitleEngine, TitlePullProgress, TitleStatus, TranscriptSegment } from "./types.ts";

export interface TitleInput {
  transcript: TranscriptSegment[] | null;
  language?: string;
  events: IndexedEvent[];
}

export type TitleSource = "apple" | "ollama" | "deterministic";

export interface GeneratedTitle {
  title: string;
  source: TitleSource;
}

export interface TitleOptions {
  /** Set false to disable automatic titles. Defaults to true unless TAPE_AUTO_TITLE is 0/false/off. */
  enabled?: boolean;
  /** Path to the Swift helper binary supporting `--generate-title`. */
  appleHelper?: string | null;
  /** Local Ollama base URL (loopback only). Defaults to TAPE_OLLAMA_URL or http://127.0.0.1:11434. */
  ollamaUrl?: string | null;
  /** Specific Ollama model override (takes precedence over settings and auto-detect). */
  ollamaModel?: string;
  /** User-chosen Ollama model from Tape settings; ignored if uninstalled or overridden by TAPE_OLLAMA_MODEL. */
  preferredOllamaModel?: string | null;
  /** Timeouts in milliseconds. */
  appleTimeoutMs?: number;
  ollamaProbeTimeoutMs?: number;
  ollamaTimeoutMs?: number;
  /** Override ollama binary detection (for tests). */
  ollamaInstalled?: boolean;
}

export const RECOMMENDED_OLLAMA_MODEL = "gemma3:4b";
export const RECOMMENDED_OLLAMA_SIZE = "~3.3 GB";

export const TITLE_INSTRUCTIONS = [
  "Generate a concise 3 to 7 word title for a developer screen recording.",
  "Rules:",
  "- Language: write strictly in the language of the voiceover (English only if there is no voiceover). Do not translate into English.",
  "- Content: summarize the main UI topic, change, or action from the whole recording. Skip opening filler words. Only mention what is actually in the transcript or events — never invent bugs or details.",
  "- Style: natural sentence-case phrase (like a GitHub issue title). Keep technical UI terms as spoken. No quotes, no prefix, no markdown, no trailing period.",
  "- Output ONLY the title on a single line.",
].join("\n");

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const OLLAMA_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$/;
const NON_CHAT_MODEL = /(embed|rerank|bge-|minilm|nomic-embed|mxbai-embed|snowflake-arctic|whisper|tts)/i;
/** Reasoning-first models that spend a short token budget on internal reasoning unless handled specially. */
const THINKING_MODEL = /(?:^|[/:_-])(?:deepseek-r1|qwq|qwen3(?![a-z0-9._-]*instruct)|gemma4)(?:[:/_-]|$)/i;
/** Models where Ollama's `think: false` cleanly disables thinking without leaking reasoning into content. */
const THINK_OFF_MODEL = /(?:^|[/:_-])gemma4(?:[:/_-]|$)/i;
const SWEET_SPOT_MIN_BYTES = 1_800_000_000;
const SWEET_SPOT_MAX_BYTES = 6_500_000_000;
const TITLE_PREFIX = /^(?:title|tytuł|tytul|summary|podsumowanie|recording|nagranie|subject)\s*:\s*/i;
const FILLER_PREFIX =
  /^(?:(?:so|okay|ok|alright|all right|well|hey|hi|look|see|um+|uh+|uhm+|er+)\b|(?:zobacz(?:cie)?|słuchaj(?:cie)?|okej|ok|dobra|no więc|więc|hej|cześć|to jest|eee+|yyy+|mmm+)\b)[\s,.:;!-]+/iu;
const QUOTE_PAIRS: Array<[string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["„", "”"],
  ["«", "»"],
];
const languageDisplayNames = new Intl.DisplayNames(["en"], { type: "language" });

export function isValidOllamaModelName(name: string): boolean {
  return OLLAMA_MODEL_NAME.test(name.trim());
}

function formatLanguage(code: string): string {
  const clean = code.trim();
  if (!clean) return "";
  try {
    const label = languageDisplayNames.of(clean);
    if (label && label.toLowerCase() !== clean.toLowerCase()) return `${label} (${clean})`;
  } catch {
    // Unknown or non-standard language tag: fall back to the raw code.
  }
  return clean;
}

function autoTitleDisabled(opts: TitleOptions): boolean {
  if (opts.enabled === false) return true;
  const env = process.env.TAPE_AUTO_TITLE?.trim().toLowerCase();
  return env === "0" || env === "false" || env === "off" || env === "no";
}

function cleanPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.pathname || "/";
  } catch {
    return rawUrl.split(/[?#]/)[0] ?? rawUrl;
  }
}

function cleanPageUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
    return `${u.host}${path}`;
  } catch {
    return (rawUrl.split(/[?#]/)[0] ?? rawUrl).replace(/^https?:\/\//, "");
  }
}

function clampWords(text: string, max: number, ellipsis = false): string {
  const s = text.trim();
  if (s.length <= max) return s;
  const limit = ellipsis ? max - 1 : max;
  const cut = s.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  const head = space >= Math.floor(limit * 0.5) ? cut.slice(0, space) : cut;
  const clean = head.replace(/[\s,.:;—–-]+$/, "");
  return ellipsis ? `${clean}…` : clean;
}

function capitalize(text: string): string {
  const chars = Array.from(text);
  if (!chars.length) return text;
  chars[0] = chars[0]!.toLocaleUpperCase();
  return chars.join("");
}

/** Cleans model output into a single short title line. Returns null if nothing usable remains. */
export function sanitizeTitle(raw: string, maxLength = 100): string | null {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const firstLine = withoutThink
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return null;

  let s = firstLine
    .replace(/^#+\s*/, "")
    .replace(/^[-*•]\s*/, "")
    .replace(/[*_`]+/g, "")
    .replace(TITLE_PREFIX, "")
    .trim();

  for (const [open, close] of QUOTE_PAIRS) {
    if (s.startsWith(open) && s.endsWith(close) && s.length > open.length + close.length) {
      s = s.slice(open.length, s.length - close.length).trim();
    }
  }

  s = s
    .replace(/\s+/g, " ")
    .replace(/[.!?:;,]+$/, "")
    .trim();
  if (s.length < 2) return null;
  return clampWords(s, maxLength, false);
}

/**
 * Compact, local-only prompt context for on-device title models.
 * Deliberately excludes request/response bodies, headers, typed inputs, and URL query strings.
 */
export function buildTitlePrompt(input: TitleInput): string | null {
  const lines: string[] = [];
  const speech = input.transcript?.length ? toPlainText(input.transcript) : "";
  const language = input.language ? formatLanguage(input.language) : "";
  if (language) lines.push(`Required output language: ${language}`);
  if (speech) lines.push(`Voiceover: ${clampWords(speech, 1000, true)}`);

  const tab =
    input.events.find((e): e is IndexedEvent & { kind: "tab" } => e.kind === "tab" && !!e.title?.trim()) ??
    input.events.find((e): e is IndexedEvent & { kind: "tab" | "navigation" } => e.kind === "tab" || e.kind === "navigation");
  if (tab) {
    const label = tab.kind === "tab" && tab.title?.trim() ? `${oneLine(tab.title, 80)} (${cleanPageUrl(tab.url)})` : cleanPageUrl(tab.url);
    lines.push(`Page: ${label}`);
  }

  const failures: string[] = [];
  const seenFail = new Set<string>();
  for (const e of input.events) {
    if (e.kind !== "network" || !isFailure(e)) continue;
    const summary = `${e.method} ${cleanPath(e.url)} → ${e.status ?? e.error ?? "failed"}`;
    if (seenFail.has(summary)) continue;
    seenFail.add(summary);
    failures.push(summary);
    if (failures.length >= 3) break;
  }
  if (failures.length) lines.push(`Failed requests: ${failures.join("; ")}`);

  const errors: string[] = [];
  const seenErr = new Set<string>();
  for (const e of input.events) {
    if (e.kind !== "console" || e.level !== "error") continue;
    const msg = oneLine(e.message, 120);
    if (seenErr.has(msg)) continue;
    seenErr.add(msg);
    errors.push(msg);
    if (errors.length >= 2) break;
  }
  if (errors.length) lines.push(`Console errors: ${errors.join("; ")}`);

  const clicks: string[] = [];
  const seenClicks = new Set<string>();
  for (const e of input.events) {
    if (e.kind !== "click" || !e.text?.trim()) continue;
    const label = oneLine(e.text, 40);
    if (seenClicks.has(label)) continue;
    seenClicks.add(label);
    clicks.push(label);
    if (clicks.length >= 3) break;
  }
  if (clicks.length) lines.push(`Clicks: ${clicks.join(", ")}`);

  if (!speech && lines.length === 0) return null;
  if (!speech && lines.length === 1 && lines[0]!.startsWith("Required output language:")) return null;
  return lines.join("\n");
}

/** Only loopback HTTP URLs are allowed so title generation can never send data off-machine. */
export function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

interface OllamaTag {
  name?: string;
  size?: number;
  /** Set on an Ollama Cloud model: it runs on ollama.com, not on this Mac. */
  remote_host?: string;
}

function isRecommendedModel(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === RECOMMENDED_OLLAMA_MODEL || lower === "gemma3:latest";
}

function modelTier(m: { name: string; size?: number }): number {
  if (isRecommendedModel(m.name)) return 0;
  const thinking = THINKING_MODEL.test(m.name);
  if (thinking) return 3;
  if (m.size === undefined) return 1;
  if (m.size >= SWEET_SPOT_MIN_BYTES && m.size <= SWEET_SPOT_MAX_BYTES) return 1;
  if (m.size < SWEET_SPOT_MIN_BYTES) return 2;
  return 3;
}

/**
 * Picks usable chat models ordered by local titling quality and speed:
 * 0. Recommended model (gemma3:4b)
 * 1. Fast multilingual sweet-spot instruction models (1.8–6.5 GB), smallest first
 * 2. Tiny instruction models (< 1.8 GB), largest first
 * 3. Reasoning-first or heavy (> 6.5 GB) models, smallest first
 */
export function usableOllamaModels(models: OllamaTag[]): string[] {
  return models
    .filter((m): m is OllamaTag & { name: string } => typeof m.name === "string" && m.name.trim().length > 0)
    .filter((m) => !NON_CHAT_MODEL.test(m.name) && !isCloudModel(m))
    .sort((a, b) => {
      const ta = modelTier(a);
      const tb = modelTier(b);
      if (ta !== tb) return ta - tb;
      const sa = a.size ?? Number.MAX_SAFE_INTEGER;
      const sb = b.size ?? Number.MAX_SAFE_INTEGER;
      // Among tiny (<1.8 GB) models, prefer the larger one (e.g. 1.5B over 0.5B); otherwise smallest/fastest first.
      return ta === 2 ? sb - sa : sa - sb;
    })
    .map((m) => m.name);
}

/** An Ollama Cloud model runs on ollama.com: text sent to it would leave this Mac. */
const isCloudModel = (m: OllamaTag & { name: string }): boolean => !!m.remote_host || /(?:^|[:-])cloud$/i.test(m.name);

/** Picks the best installed chat model for fast, multilingual local titling. */
export function pickOllamaModel(models: OllamaTag[]): string | null {
  return usableOllamaModels(models)[0] ?? null;
}

function ollamaBinaryInstalled(): boolean {
  for (const dir of [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin"]) {
    if (dir && existsSync(join(dir, "ollama"))) return true;
  }
  return false;
}

function resolvedOllamaUrl(opts: TitleOptions): string {
  return (opts.ollamaUrl ?? process.env.TAPE_OLLAMA_URL ?? DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
}

function buildSetupInstructions(installed: boolean, running: boolean, url: string): { command: string; agentPrompt: string } {
  const model = RECOMMENDED_OLLAMA_MODEL;
  if (running) {
    return {
      command: `ollama pull ${model}`,
      agentPrompt: `Set up local AI titles for Tape on this Mac. Ollama is already running at ${url}. Run \`ollama pull ${model}\` and verify \`curl -s ${url}/api/tags\` lists it. Tape detects the model automatically; no config change is needed.`,
    };
  }
  if (installed) {
    return {
      command: `brew services start ollama && ollama pull ${model}`,
      agentPrompt: `Set up local AI titles for Tape on this Mac. Ollama is installed but not running: start it (\`brew services start ollama\` or \`ollama serve\`), run \`ollama pull ${model}\`, and verify \`curl -s ${url}/api/tags\` lists it. Tape detects the model automatically; no config change is needed.`,
    };
  }
  return {
    command: `brew install ollama && brew services start ollama && ollama pull ${model}`,
    agentPrompt: `Set up local AI titles for Tape on this Mac: install Ollama (\`brew install ollama\`), start it (\`brew services start ollama\`), run \`ollama pull ${model}\`, and verify \`curl -s ${url}/api/tags\` lists it. Tape detects the model automatically; no config change is needed.`,
  };
}

/** Reports which local title engine is active and how to enable an on-device model. */
export async function getTitleStatus(opts: TitleOptions = {}, pulling: TitlePullProgress | null = null): Promise<TitleStatus> {
  const disabled = autoTitleDisabled(opts);
  const explicitHelper = opts.appleHelper === null ? null : (opts.appleHelper ?? process.env.TAPE_TITLE_HELPER);
  const appleSupported = explicitHelper ? true : process.platform === "darwin" && darwinMajor() >= 25;
  const helperPath = opts.appleHelper === null ? null : (explicitHelper ?? (appleSupported ? defaultAppleHelper() : null));
  const appleAvailable = appleSupported && !!helperPath && existsSync(helperPath);

  const url = opts.ollamaUrl === null ? DEFAULT_OLLAMA_URL : resolvedOllamaUrl(opts);
  const installed = opts.ollamaInstalled ?? ollamaBinaryInstalled();
  let running = false;
  let models: string[] = [];

  if (opts.ollamaUrl !== null && isLoopbackUrl(url)) {
    try {
      const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(opts.ollamaProbeTimeoutMs ?? 800) });
      if (res.ok) {
        running = true;
        const body = (await res.json()) as { models?: OllamaTag[] };
        models = usableOllamaModels(body.models ?? []);
      }
    } catch {
      running = false;
    }
  }

  const hardModel = opts.ollamaModel ?? process.env.TAPE_OLLAMA_MODEL;
  const preferredModel = opts.preferredOllamaModel?.trim() || null;
  const selectedModel = hardModel ? null : preferredModel && models.includes(preferredModel) ? preferredModel : null;
  const ollamaModel = hardModel || selectedModel || models[0];
  const ollamaReady = running && !!ollamaModel;

  let active: TitleEngine;
  let model: string | undefined;
  if (disabled) {
    active = "disabled";
  } else if (appleAvailable) {
    active = "apple";
  } else if (ollamaReady) {
    active = "ollama";
    model = ollamaModel;
  } else {
    active = "deterministic";
  }

  return {
    active,
    model,
    apple: { supported: appleSupported, available: appleAvailable },
    ollama: {
      url,
      installed: installed || running,
      running,
      models,
      selectedModel,
      modelLocked: !!hardModel,
      recommendedModel: RECOMMENDED_OLLAMA_MODEL,
      recommendedSize: RECOMMENDED_OLLAMA_SIZE,
      pulling,
    },
    setup: buildSetupInstructions(installed || running, running, url),
  };
}

/** Pulls a model into the local loopback Ollama instance, reporting streaming progress. */
export async function pullOllamaModel(
  model = RECOMMENDED_OLLAMA_MODEL,
  opts: TitleOptions = {},
  onProgress?: (progress: TitlePullProgress) => void,
): Promise<void> {
  const name = model.trim();
  if (!OLLAMA_MODEL_NAME.test(name)) {
    throw Object.assign(new Error(`Invalid model name: ${model}`), { status: 400 });
  }
  if (opts.ollamaUrl === null) {
    throw Object.assign(new Error("Local Ollama is disabled"), { status: 400 });
  }
  const baseUrl = resolvedOllamaUrl(opts);
  if (!isLoopbackUrl(baseUrl)) {
    throw Object.assign(new Error("Ollama URL must be a local loopback address"), { status: 400 });
  }

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, stream: true }),
    });
  } catch {
    throw Object.assign(new Error(`Could not reach local Ollama at ${baseUrl}`), { status: 503 });
  }
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).trim();
    throw Object.assign(new Error(text || `Ollama pull failed with HTTP ${res.status}`), { status: 502 });
  }
  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: { status?: string; completed?: number; total?: number; error?: string };
    try {
      parsed = JSON.parse(trimmed) as { status?: string; completed?: number; total?: number; error?: string };
    } catch {
      return;
    }
    if (parsed.error) throw new Error(parsed.error);
    onProgress?.({
      model: name,
      status: parsed.status ?? "pulling",
      completed: typeof parsed.completed === "number" ? parsed.completed : undefined,
      total: typeof parsed.total === "number" ? parsed.total : undefined,
    });
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      handleLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
    }
  }
  if (buf.trim()) handleLine(buf);
}

function defaultAppleHelper(): string | null {
  // In Tape.app the daemon runs from Contents/Resources, so the helper is the app's own binary.
  const candidates = RELEASE
    ? [join(ROOT, "..", "MacOS", "Tape")]
    : [
        join(homedir(), "Applications", "Tape.app", "Contents", "MacOS", "Tape"),
        join(ROOT, "apps", "macos", ".build", "release", "Tape"),
        join(ROOT, "apps", "macos", ".build", "debug", "Tape"),
      ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function darwinMajor(): number {
  const m = release().match(/^(\d+)/);
  return m ? Number(m[1]) : 0;
}

function runHelperWithStdin(cmd: string, args: string[], stdinText: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"] });
    const out: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) finish(Buffer.concat(out).toString("utf8"));
      else finish(null);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText, "utf8");
  });
}

/**
 * Runs Apple's on-device FoundationModels through the app's own binary (`Tape <flag>`, input on stdin) on macOS 26+.
 * Null when the helper is missing, not supported, fails or times out.
 */
export async function runAppleHelper(
  flags: string | string[],
  input: string,
  opts: TitleOptions = {},
  timeoutMs = 10_000,
): Promise<string | null> {
  if (opts.appleHelper === null) return null;
  const explicit = opts.appleHelper ?? process.env.TAPE_TITLE_HELPER;
  // FoundationModels ships in macOS 26 (Darwin 25+). Skip spawning on older macOS unless a helper was explicitly set.
  if (!explicit && (process.platform !== "darwin" || darwinMajor() < 25)) return null;
  const helper = explicit ?? defaultAppleHelper();
  if (!helper || !existsSync(helper)) return null;
  return runHelperWithStdin(helper, typeof flags === "string" ? [flags] : flags, input, timeoutMs);
}

/** Runs Apple's on-device FoundationModels via `Tape --generate-title` on macOS 26+. */
export async function tryAppleFoundationModels(prompt: string, opts: TitleOptions = {}): Promise<string | null> {
  const out = await runAppleHelper("--generate-title", prompt, opts, opts.appleTimeoutMs ?? 10_000);
  return out ? sanitizeTitle(out) : null;
}

/**
 * One chat turn with the local loopback Ollama: the chosen model (settings, else the best installed one).
 * Returns the raw reply, or null when Ollama is off, not running, has no chat model, fails or times out.
 */
export async function ollamaChat(
  system: string,
  user: string,
  opts: TitleOptions = {},
  chat: { numPredict: number; temperature?: number; timeoutMs?: number },
): Promise<string | null> {
  if (opts.ollamaUrl === null) return null;
  const baseUrl = (opts.ollamaUrl ?? process.env.TAPE_OLLAMA_URL ?? DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  if (!isLoopbackUrl(baseUrl)) return null;

  let model = opts.ollamaModel ?? process.env.TAPE_OLLAMA_MODEL;
  if (model && isCloudModel({ name: model })) return null;
  if (!model) {
    try {
      const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(opts.ollamaProbeTimeoutMs ?? 800) });
      if (!res.ok) return null;
      const body = (await res.json()) as { models?: OllamaTag[] };
      const available = usableOllamaModels(body.models ?? []);
      const preferred = opts.preferredOllamaModel?.trim();
      model = preferred && available.includes(preferred) ? preferred : available[0];
    } catch {
      return null;
    }
  }
  if (!model) return null;

  const payload: Record<string, unknown> = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    stream: false,
    options: { temperature: chat.temperature ?? 0.2, num_predict: chat.numPredict },
  };
  if (THINK_OFF_MODEL.test(model)) payload.think = false;

  try {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(chat.timeoutMs ?? opts.ollamaTimeoutMs ?? 15_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { message?: { content?: string }; response?: string };
    const text = typeof body.message?.content === "string" ? body.message.content : body.response;
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

/** Queries a local loopback Ollama server if running and a chat model is available. */
export async function tryOllama(prompt: string, opts: TitleOptions = {}): Promise<string | null> {
  const text = await ollamaChat(TITLE_INSTRUCTIONS, `${prompt}\n\nTitle:`, opts, { numPredict: 48 });
  return text === null ? null : sanitizeTitle(text);
}

function formatFailure(e: NetworkEvent): string {
  const path = cleanPath(e.url);
  const status = e.status !== undefined ? String(e.status) : "failed";
  return `${e.method} ${path} ${status}`;
}

/** Instant, zero-dependency fallback from the first spoken sentence or the active tab + salient event. */
export function deterministicTitle(input: TitleInput): string | null {
  const speech = input.transcript?.length ? toPlainText(input.transcript) : "";
  if (speech) {
    let text = speech.trim();
    for (let i = 0; i < 2; i++) {
      const stripped = text.replace(FILLER_PREFIX, "").trim();
      if (!stripped || stripped === text) break;
      text = stripped;
    }
    const sentence = text.split(/(?<=[.!?])\s+|\r?\n/)[0]?.trim() ?? text;
    const cleaned = sentence.replace(/[.!?:;,]+$/, "").trim();
    if (cleaned.length >= 2) return clampWords(capitalize(cleaned), 72, true);
  }

  const tabWithTitle = input.events.find((e): e is IndexedEvent & { kind: "tab" } => e.kind === "tab" && !!e.title?.trim());
  const firstNav = input.events.find(
    (e): e is IndexedEvent & { kind: "tab" | "navigation" } => e.kind === "tab" || e.kind === "navigation",
  );
  const page = tabWithTitle?.title ? oneLine(tabWithTitle.title, 48) : firstNav ? cleanPageUrl(firstNav.url) : null;

  const failedReq = input.events.find((e): e is IndexedEvent & NetworkEvent => e.kind === "network" && isFailure(e));
  const consoleErr = input.events.find((e) => e.kind === "console" && e.level === "error");
  const click = input.events.find((e) => e.kind === "click" && e.text?.trim());

  const signal = failedReq
    ? formatFailure(failedReq)
    : consoleErr && consoleErr.kind === "console"
      ? clampWords(oneLine(consoleErr.message, 60), 48, true)
      : click && click.kind === "click" && click.text
        ? clampWords(oneLine(click.text, 40), 40, true)
        : null;

  if (page && signal) {
    if (signal.toLowerCase().includes(page.toLowerCase())) return clampWords(signal, 80, true);
    return clampWords(`${page} — ${signal}`, 80, true);
  }
  if (signal) return clampWords(signal, 80, true);
  if (page) return clampWords(page, 80, true);
  return null;
}

/**
 * Generates a short local title for a recording:
 * 1. Apple on-device FoundationModels (macOS 26+)
 * 2. Local loopback Ollama if running with a chat model
 * 3. Deterministic fallback from voiceover or active tab + events
 *
 * Nothing ever leaves the machine.
 */
export async function generateTitle(input: TitleInput, opts: TitleOptions = {}): Promise<GeneratedTitle | null> {
  if (autoTitleDisabled(opts)) return null;
  const prompt = buildTitlePrompt(input);
  if (prompt) {
    const apple = await tryAppleFoundationModels(prompt, opts);
    if (apple) return { title: apple, source: "apple" };

    const ollama = await tryOllama(prompt, opts);
    if (ollama) return { title: ollama, source: "ollama" };
  }

  const fallback = deterministicTitle(input);
  return fallback ? { title: fallback, source: "deterministic" } : null;
}
