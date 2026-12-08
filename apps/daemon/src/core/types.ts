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
  /** The app's panel after a recording stops (#90). Absent until Settings saves it, which means off. */
  postStopHud?: PostStopHud;
  /** Local agents the panel can send a recording to (#90). Absent until Settings saves some. */
  dispatch?: DispatchSettings;
}

/** The post-stop panel: shown after each stop when enabled; focusOnStop takes the keyboard at once. */
export interface PostStopHud {
  enabled: boolean;
  focusOnStop: boolean;
}

/** A local agent the post-stop panel sends recordings to; the panel's key is its place in the list (1 to 9). */
export interface DispatchTarget {
  /** Stable across edits, so the app keeps asking for the same one. */
  id: string;
  name: string;
  /** Split like shell words and run without a shell; {{ref}}, {{note}}, {{url}}, {{id}}, {{number}} fill arguments. */
  command: string;
  /** Where the command runs (/… or ~/…); the home folder when absent. */
  cwd?: string;
}

export interface DispatchSettings {
  targets: DispatchTarget[];
}

/** POST /api/recordings/<id>/dispatch's answer once the command started. */
export interface DispatchResult {
  ok: true;
  target: string;
  /** The command's output, for when it did not do what the person expected. */
  log: string;
  /** Set when the command already finished (successfully) before Tape answered, like `open`. */
  exitCode?: number;
}

/** PUT /api/settings: every field is optional and only the given ones change. */
export interface SettingsPatch {
  retentionDays?: RetentionDays;
  dismissNotice?: true;
  postStopHud?: Partial<PostStopHud>;
  /** Replaces the whole list; a target without an id gets one. */
  dispatch?: { targets: (Omit<DispatchTarget, "id"> & { id?: string })[] };
}
