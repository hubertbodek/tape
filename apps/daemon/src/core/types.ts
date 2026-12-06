// Shapes stored on disk. One recording = one directory:
//   meta.json        RecordingMeta
//   video.mp4        screen + microphone
//   events.jsonl     one CapturedEvent per line, as received from capture sources
//   transcript.json  TranscriptSegment[] (whisper output, ms relative to video start)
//   transcript.vtt   the same as WebVTT

export type RecordingStatus = "recording" | "processing" | "ready" | "failed";

export interface RecordingMeta {
  id: string;
  title?: string;
  createdAt: string; // ISO
  /** Epoch ms of video time 0. Every event offset is measured from here. */
  startedAtMs: number;
  endedAtMs?: number;
  durationMs?: number;
  status: RecordingStatus;
  error?: string;
  video?: { file: string; width?: number; height?: number; hasAudio?: boolean };
  transcript?: {
    status: "pending" | "done" | "failed" | "none";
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

export type AgentId = "claude-code" | "claude-desktop" | "codex" | "cursor" | "vscode" | "other";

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
    recommendedModel: string;
    recommendedSize: string;
    pulling?: TitlePullProgress | null;
  };
  setup: {
    command: string;
    agentPrompt: string;
  };
}
