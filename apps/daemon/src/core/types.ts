// Shapes stored on disk. One recording = one directory:
//   meta.json        RecordingMeta
//   video.mp4        screen + microphone
//   events.jsonl     one CapturedEvent per line, as received from capture sources
//   transcript.json  TranscriptSegment[] (whisper output, ms relative to video start)
//   transcript.vtt   the same as WebVTT
//   keyframes.json   number[]: ms of each sampled frame where the screen visibly changed (screen.ts)
//   ocr.json         OcrFrame[]: the text on screen at each keyframe, read by Apple Vision (Tape --ocr); only inside Tape.app
//   redactions.json  Redactions: areas masked in frames sent to agents (redact.ts); boxes and kinds only, never the text

export type RecordingStatus = "recording" | "processing" | "ready" | "failed";

export interface RecordingMeta {
  id: string;
  /** Monotonic local tape number (#1, #2, ...) for human-friendly tape://N refs. Absent on older recordings. */
  number?: number;
  title?: string;
  /** The title came from auto-titling, not the user: processing may replace it with a better one (after a waiting transcript). */
  titleGenerated?: boolean;
  createdAt: string; // ISO
  /** Epoch ms of video time 0. Every event offset is measured from here. */
  startedAtMs: number;
  endedAtMs?: number;
  durationMs?: number;
  status: RecordingStatus;
  error?: string;
  video?: { file: string; width?: number; height?: number; hasAudio?: boolean };
  transcript?: {
    /** "waiting": the whisper model is not downloaded yet; the daemon transcribes once it is. */
    status: "pending" | "waiting" | "done" | "failed" | "none";
    language?: string;
    model?: string;
    error?: string;
  };
  /** Visual-change keyframes and on-screen text (keyframes.json, ocr.json). Absent before processing reaches it. */
  screen?: {
    /** "failed": no keyframes (see error); OCR failing alone still counts as "done", with the error. */
    status: "done" | "failed";
    /** How many keyframes keyframes.json holds. */
    keyframes?: number;
    /** "vision" when Apple Vision read the keyframes' text into ocr.json; absent when no OCR helper ran (outside Tape.app). */
    ocr?: "vision";
    /** Wall time of sampling plus OCR. */
    tookMs?: number;
    error?: string;
  };
  /** Capture sources that sent events (browser extension instances). */
  sources?: CaptureSource[];
  /** Which browser tabs the extension captured: only the one in front, or every open tab. */
  captureScope?: CaptureScope;
  host?: { os?: string; display?: string };
}

export type CaptureScope = "activeTab" | "allTabs";

export interface CaptureSource {
  id: string;
  name: string; // e.g. "Helium 141"
  kind: string; // "chromium"
  /** The Tape extension's manifest version, and the hash of its files when loaded from Tape's copy (version.json). */
  version?: string;
  build?: string;
}

interface EventBase {
  /** Epoch ms when it happened (for network: when the request started). */
  t: number;
  sourceId?: string;
  tabId?: number;
  pageUrl?: string;
}

export interface NetworkEvent extends EventBase {
  kind: "network";
  requestId: string;
  method: string;
  url: string;
  /** fetch | xhr | document | script | image | ... */
  resourceType: string;
  status?: number;
  statusText?: string;
  durationMs?: number;
  error?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  responseBodyTruncated?: boolean;
  mimeType?: string;
}

export interface ConsoleEvent extends EventBase {
  kind: "console";
  level: "error" | "warn" | "info" | "log" | "debug";
  message: string;
  stack?: string;
  /** "console" for console.* calls, "exception" for uncaught errors and rejections. */
  origin?: "console" | "exception";
}

export interface NavigationEvent extends EventBase {
  kind: "navigation";
  url: string;
  transition?: string;
}

/** The user brought another browser tab to the front. `initial` marks the tab in front when recording started. */
export interface TabEvent extends EventBase {
  kind: "tab";
  url: string;
  title?: string;
  initial?: boolean;
}

export interface ClickEvent extends EventBase {
  kind: "click";
  selector: string;
  text?: string;
  tag?: string;
  x?: number;
  y?: number;
}

export interface InputEvent extends EventBase {
  kind: "input";
  selector: string;
  value: string;
  tag?: string;
}

export type CapturedEvent = NetworkEvent | ConsoleEvent | NavigationEvent | TabEvent | ClickEvent | InputEvent;
export type EventKind = CapturedEvent["kind"];

/** An event placed on the recording's clock. `index` is stable for one recording. */
export type IndexedEvent = CapturedEvent & { index: number; ms: number };

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
}

// --- API shapes (not stored) ---

export type AgentId = "claude-code" | "claude-desktop" | "codex" | "cursor" | "antigravity" | "vscode" | "other";

/** "stale": registered, but with another command or path (an old checkout, a moved Node). */
export type Connection = "connected" | "stale" | "missing" | "unknown";

export interface AgentStatus {
  id: AgentId;
  name: string;
  /** False when the agent is not installed on this Mac; manual steps still apply. */
  installed: boolean;
  /** Whether Tape can register itself (an install button) or only show manual steps. */
  canInstall: boolean;
  connection: Connection;
  /** What the agent currently runs for "tape", when registered. */
  current?: { command: string; args: string[] };
  /** What to do after installing, e.g. restart the app. */
  afterInstall?: string;
  manual: { kind: "command" | "json"; text: string; file?: string };
}

export type ModelId = "whisper" | "vad";
export type ModelStatus = "missing" | "downloading" | "verifying" | "present" | "failed";

export interface ModelState {
  id: ModelId;
  label: string;
  file: string;
  /** Transcription needs it; the VAD model only sharpens timestamps. */
  required: boolean;
  status: ModelStatus;
  /** Where the file is (present) or will be written. */
  path: string;
  /** Bytes on disk so far, counting a partial download that the next start resumes. */
  bytes: number;
  total?: number;
  error?: string;
}

/** GET /api/setup: what the setup screen and the doctor check on the daemon's side. */
export interface SetupReport {
  models: ModelState[];
  downloading: boolean;
  extension: {
    connected: CaptureSource[];
    /** The folder to load unpacked in the browser; null when the daemon has no extension to copy there. */
    folder: string | null;
    /** Chrome Web Store listing URL once published (#22); null while unpacked loading is the default. */
    storeUrl: string | null;
  };
  /** Command-line tools processing needs; path null when not found. */
  tools: { name: string; path: string | null }[];
  daemon: { url: string; home: string; checkout?: { path: string; branch?: string; commit?: string } };
}

export type TitleEngine = "apple" | "ollama" | "deterministic" | "disabled";

export interface TitlePullProgress {
  model: string;
  status: string;
  completed?: number;
  total?: number;
  error?: string;
}

export interface TitleStatus {
  active: TitleEngine;
  model?: string;
  apple: {
    supported: boolean;
    available: boolean;
  };
  ollama: {
    url: string;
    installed: boolean;
    running: boolean;
    models: string[];
    /** User-chosen Ollama model from settings, or null when Tape picks automatically. */
    selectedModel?: string | null;
    /** True when TAPE_OLLAMA_MODEL (or daemon config) overrides the UI model choice. */
    modelLocked?: boolean;
    recommendedModel: string;
    recommendedSize: string;
    pulling?: TitlePullProgress | null;
  };
  setup: {
    command: string;
    agentPrompt: string;
  };
}

/** How many days Tape keeps a recording before moving it to the Trash; null keeps them forever. */
export type RetentionDays = 7 | 14 | 30 | 90 | null;

/** GET /api/settings, and what PUT /api/settings answers with. */
export interface TapeSettings {
  retentionDays: RetentionDays;
  /**
   * A library that existed before retention shipped keeps every recording until this time, so the person
   * sees the notice first. Absent once it has passed or the person chose a retention in Settings.
   */
  retentionStartsAt?: string;
  /** The upgrade notice: `count` recordings go to the Trash at `at`. Absent once dismissed or past. */
  notice?: { at: string; count: number };
}

/** PUT /api/settings: every field is optional and only the given ones change. */
export interface SettingsPatch {
  retentionDays?: RetentionDays;
  dismissNotice?: true;
}

/** A box on the frame as 0..1 fractions from the top left, like get_frames' `region`. */
export interface OcrBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One line or run of text Apple Vision found on screen. */
export interface OcrBlock {
  text: string;
  box: OcrBox;
}

/** The text on screen at one keyframe. `text` is every block's text, one per line, in reading order. */
export interface OcrFrame {
  ms: number;
  text: string;
  blocks: OcrBlock[];
}

/** What a detector found (secrets.ts), or "manual" for a box the user drew in the viewer. */
export type RedactionKind = "api-key" | "jwt" | "private-key" | "env-secret" | "password" | "card" | "token" | "manual";

/**
 * An area masked with a solid box in every frame sent to an agent between fromMs and toMs (inclusive). video.mp4 stays
 * as recorded; the viewer lists these and can turn each one off.
 */
export interface RedactionRegion {
  id: string;
  kind: RedactionKind;
  box: OcrBox;
  fromMs: number;
  toMs: number;
  enabled: boolean;
  /** "auto": a detector found it in the screen text; "manual": the user drew it. */
  source: "auto" | "manual";
}

/** redactions.json. `scanned` lists the frames (ms) already read for secrets, so each is read once. */
export interface Redactions {
  regions: RedactionRegion[];
  scanned: number[];
}

/** PATCH /api/recordings/:id/redactions: turn regions on or off, add boxes the user drew, remove those. */
export interface RedactionsPatch {
  enabled?: Record<string, boolean>;
  add?: Array<{ box: OcrBox; fromMs?: number; toMs?: number }>;
  /** Only boxes the user drew can be removed; a detected one is turned off instead. */
  remove?: string[];
}
