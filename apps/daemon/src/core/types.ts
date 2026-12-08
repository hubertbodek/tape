// Shapes stored on disk. One recording = one directory:
//   meta.json        RecordingMeta
//   video.mp4        screen + microphone
//   events.jsonl     one CapturedEvent per line, as received from capture sources
//   transcript.json  TranscriptSegment[] (whisper output, ms relative to video start)
//   transcript.vtt   the same as WebVTT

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

/** The shortcuts Settings offers for dictation (#98). */
export type DictationPreset = "ctrl-opt-space" | "ctrl-opt-d" | "ctrl-shift-space";

/**
 * The global shortcut that starts dictation: a preset, or one the person recorded, written `ctrl+opt+shift+cmd+<code>`
 * with the modifiers it has and a KeyboardEvent.code (core/hotkey.ts). Carbon hot keys need a key besides the modifiers.
 */
export type DictationHotkey = DictationPreset | (string & {});

/** Hold: speak while the shortcut is down (a quick tap keeps listening until the next press). Toggle: press to start, press to stop. */
export type DictationMode = "hold" | "toggle";

/** Push-to-talk dictation, kept under `dictation` in settings.json. */
export interface DictationSettings {
  enabled: boolean;
  hotkey: DictationHotkey;
  mode: DictationMode;
  /** Paste into the app in front (needs Accessibility); without it, or when off, the text is copied. */
  autoPaste: boolean;
  /** Clean up the text with the local model that titles recordings (#79). Off: Whisper's text as is, the fastest. */
  polish: boolean;
  /** Names and jargon Whisper should spell this way, passed as its prompt. */
  vocabulary: string[];
}

/** PUT /api/dictation: only the given fields change. */
export type DictationPatch = Partial<DictationSettings>;

/** GET /api/dictation, and what PUT answers with. */
export interface DictationStatus {
  settings: DictationSettings;
  engine: {
    /** server: whisper-server keeps the model loaded between dictations; cli: whisper-cli loads it every time. */
    kind: "server" | "cli";
    /** The model is in memory now (the server runs). */
    loaded: boolean;
    /** How long the server keeps the model after the last dictation. */
    idleMinutes: number;
  };
}

/** POST /api/dictate: the text to insert, and how it was made. */
export interface DictationResult {
  text: string;
  /** Whisper's text before any cleanup. */
  raw: string;
  /** What cleaned it up: the local model, filler-word rules when no model answered, or nothing (polish off). */
  polished: "apple" | "ollama" | "rules" | null;
  engine: "server" | "cli";
  /** Whether the app should paste the text (the setting); the app still copies when Accessibility is off. */
  autoPaste: boolean;
  ms: { transcribe: number; polish: number };
}
