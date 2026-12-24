// Shapes stored on disk. One recording = one directory:
//   meta.json        RecordingMeta
//   video.mp4        screen + microphone
//   events.jsonl     one CapturedEvent per line, as received from capture sources
//   transcript.json  TranscriptSegment[] (whisper output, ms relative to video start)
//   transcript.vtt   the same as WebVTT
//   keyframes.json   number[]: ms of each sampled frame where the screen visibly changed (screen.ts)
//   ocr.json         OcrFrame[]: the text on screen at each keyframe, read by Apple Vision (Tape --ocr); only inside Tape.app
// A screenshot (kind "screenshot") is a directory of the same library with no video:
//   meta.json         RecordingMeta with `screenshot`
//   original.png      the picture as it was taken; never sent to an agent
//   annotations.json  AnnotationsFile: what the editor drew, as data (absent until the first edit)
//   image.png         the flattened picture (annotations and crop applied): what the viewer, the clipboard and agents get
//   poster.jpg        a small copy of image.png for the library's card
//   events.jsonl      the browser's context at capture time: the tab in front, recent console errors, failed requests

export type RecordingStatus = "recording" | "processing" | "ready" | "failed";

/** What a library item is. Recordings carry no `kind`: every item was one before screenshots existed. */
export type RecordingKind = "recording" | "screenshot";

export interface RecordingMeta {
  id: string;
  kind?: RecordingKind;
  /** Monotonic local tape number (#1, #2, ...) for human-friendly tape://N refs. Absent on older recordings. */
  number?: number;
  title?: string;
  /** The title came from auto-titling, not the user: processing may replace it with a better one (after a waiting transcript). */
  titleGenerated?: boolean;
  createdAt: string; // ISO
  /**
   * Epoch ms of video time 0. Every event offset is measured from here. For a screenshot: the time of its
   * earliest context event (the capture time when it has none), so the context reads as a timeline that
   * ends with the picture being taken at `endedAtMs`.
   */
  startedAtMs: number;
  endedAtMs?: number;
  durationMs?: number;
  status: RecordingStatus;
  error?: string;
  video?: { file: string; width?: number; height?: number; hasAudio?: boolean };
  /** The picture of a screenshot (kind "screenshot"). */
  screenshot?: ScreenshotInfo;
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
  /**
   * Tape Server only: what of a sent recording has arrived. The Mac sends the video last, so events and the transcript
   * are readable while it still uploads; get_frames waits for "available". Never written by the Mac's daemon.
   */
  delivery?: { video: "pending" | "available"; received?: number; total?: number };
}

export type CaptureScope = "activeTab" | "allTabs";

export type ScreenshotMode = "area" | "window" | "screen";

export interface ScreenshotInfo {
  /** Pixels of image.png, the flattened picture. */
  width: number;
  height: number;
  /** Pixels per point of the display it was taken on (2 on a Retina display). */
  scale?: number;
  mode?: ScreenshotMode;
  /** Epoch ms the picture was taken. */
  capturedAtMs: number;
  /** The app in front when it was taken, e.g. "Google Chrome". */
  app?: string;
  /** The browser tab in front, when a connected browser was the app in front. */
  page?: { url: string; title?: string };
  /** Goes up each time the editor saves a new image.png, so a viewer reloads the picture. Starts at 1. */
  revision: number;
  /** annotations.json holds at least one annotation or a crop. */
  annotated?: boolean;
}

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * One thing the editor drew, in pixels of original.png with the origin at its top-left corner.
 * `blur` and `pixelate` hide what is under them: the flattened image.png holds no original pixels there.
 */
export type Annotation =
  | { type: "arrow"; from: Point; to: Point; color: string; width: number }
  | { type: "rectangle"; rect: Rect; color: string; width: number }
  | { type: "text"; origin: Point; text: string; color: string; size: number }
  | { type: "blur"; rect: Rect }
  | { type: "pixelate"; rect: Rect };

/** annotations.json: what the editor drew on a screenshot. Written by Tape.app (Annotations.swift), validated by the daemon. */
export interface AnnotationsFile {
  version: 1;
  /** Pixels of original.png. */
  width: number;
  height: number;
  /** Pixels per point of the display it was taken on: sizes the blocks of pixelate and the strength of blur. */
  scale?: number;
  /** The part of the original that image.png keeps; null for all of it. */
  crop: Rect | null;
  items: Annotation[];
}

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
  /** Server-Sent Events (fetch or EventSource) and WebSocket traffic, merged from the "stream" records on read. */
  stream?: StreamLog;
}

/** One message on a long-lived connection, or a lifecycle note on it. */
export interface StreamMessage {
  /** Epoch ms. */
  t: number;
  /** "in": from the server; "out": sent by the page (WebSocket); "info": opened, error, reconnecting, closed. */
  dir: "in" | "out" | "info";
  /** SSE event name ("message" when unnamed); for "info": open | error | close. */
  event?: string;
  /** SSE `id:` field. */
  id?: string;
  /** Text payload, cut at the capture limit; binary frames read "[binary, N B]". */
  data: string;
  /** Payload size in bytes, when `data` is cut or binary. */
  size?: number;
  truncated?: boolean;
  binary?: boolean;
}

/** The messages of one SSE stream or WebSocket, as the reader assembles them. */
export interface StreamLog {
  messages: StreamMessage[];
  /** Messages the page saw, including those over the capture limits. */
  total: number;
  /** Payload bytes the page saw. */
  bytes: number;
  /** Messages counted but not kept: the connection passed its message or byte cap. */
  dropped?: number;
  /** Epoch ms the connection closed or failed; absent while it was still open when the recording stopped. */
  closedAt?: number;
  closeCode?: number;
  closeReason?: string;
}

/**
 * Stored in events.jsonl only: a batch of messages for the network event with the same requestId.
 * The page hook sends them while the connection is open, so a recording keeps what arrived before it stopped.
 */
export interface StreamRecord extends EventBase {
  kind: "stream";
  requestId: string;
  messages?: StreamMessage[];
  /** Running totals at this record: messages and payload bytes seen so far, kept or not. */
  total?: number;
  bytes?: number;
  /** The connection's status once known (101 for an open WebSocket, 200 for an open EventSource). */
  status?: number;
  error?: string;
  closed?: { t: number; code?: number; reason?: string };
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

/** Where a clicked element's JSX was written, in a development build: the file as the project names it, 1-based. */
export interface SourceLocation {
  file: string;
  line?: number;
  column?: number;
}

/**
 * The React components above a clicked element. Names and source locations only: props and state are never read.
 * Absent on pages without React, and on older recordings.
 */
export interface ClickComponent {
  /** The nearest component, e.g. "SaveButton". */
  name?: string;
  /** Up to 5 components, outermost first, e.g. ["BillingCard", "SaveButton"]. */
  stack?: string[];
  source?: SourceLocation;
}

export interface ClickEvent extends EventBase {
  kind: "click";
  selector: string;
  text?: string;
  tag?: string;
  x?: number;
  y?: number;
  component?: ClickComponent;
}

export interface InputEvent extends EventBase {
  kind: "input";
  selector: string;
  value: string;
  tag?: string;
}

export type CapturedEvent = NetworkEvent | ConsoleEvent | NavigationEvent | TabEvent | ClickEvent | InputEvent;
export type EventKind = CapturedEvent["kind"];
/** What events.jsonl holds: events, plus stream records that the reader folds into their network event. */
export type StoredEvent = CapturedEvent | StreamRecord;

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

/** Manual: nothing leaves the Mac until the user sends one item. Auto: each new finished item is sent. */
export type ServerMode = "manual" | "auto";

/** GET /api/server: the Tape Server this Mac sends to. The token is never in it once saved. */
export interface ServerConnection {
  connected: boolean;
  url?: string;
  mode: ServerMode;
  /** Auto sends only items made after this time (when Auto was switched on). */
  autoSince?: string;
  /** What the server answered at the last Test & save. */
  info?: ServerInfo;
}

/** GET /api/info on a Tape Server, for an owner or read token. */
export interface ServerInfo {
  name: "tape-server";
  version: string;
  /** Bytes free on the server's data disk. */
  freeBytes?: number;
  recordings: number;
  /** Days the server keeps a recording after it was last sent; null: until it is deleted. */
  retentionDays?: number | null;
  token: { name: string; kind: TokenKind };
}

export type TokenKind = "owner" | "read";

/** A token as the server lists it: never the secret, which is shown once when minted. */
export interface ServerToken {
  id: string;
  name: string;
  kind: TokenKind;
  createdAt: string;
  lastUsedAt?: string;
}

/**
 * Where one item stands on its way to the Tape Server. Absent: it is only on this Mac.
 * - queued: waiting its turn (or for the network: `offline`)
 * - uploading: files going up; `readable` once meta and events are there (an agent can read it)
 * - done: everything arrived
 * - failed: the server refused it (`error`); Retry queues it again
 */
export interface UploadState {
  state: "queued" | "uploading" | "done" | "failed";
  /** Made in Auto and still recording or processing: it goes by itself once it is ready. */
  waiting?: boolean;
  /** The last attempt could not reach the server; the queue tries again by itself. */
  offline?: boolean;
  /** Meta and events are on the server: an agent can read the item by `ref`. */
  readable: boolean;
  /** The video's bytes on the server so far (recordings only). */
  video?: { sent: number; total: number };
  error?: string;
  /** tape://r/<id>: the server's name for it. */
  ref: string;
}

/** A read token minted for another machine, with ready-to-paste setup per agent. Shown once. */
export interface RemoteAgentSetup {
  token: ServerToken & { secret: string };
  url: string;
  agents: { id: AgentId; name: string; manual: { kind: "command" | "json" | "toml"; text: string; file?: string } }[];
}

/**
 * How a search ranked its results: "hybrid" mixes the SQLite FTS5 keyword index with local embeddings,
 * "keyword" is the FTS5 index alone (no embedding model), "substring" scans the files (no index yet).
 */
export type SearchMode = "hybrid" | "keyword" | "substring";

/** Why one result matched: a keyword hit, a semantic (embedding) hit, both, or a plain substring hit. */
export type SearchMatch = "keyword" | "semantic" | "both" | "substring";

/**
 * Where a search hit's text came from: the title, the voiceover, text on screen (OCR), a page visited, a click, a
 * console error or warning, or a failed request.
 */
export type HitSource = "title" | "voice" | "screen" | "page" | "click" | "error" | "warning" | "request";

/** One matching line of a recording, with the exact ref that points at it. */
export interface SearchHit {
  source: HitSource;
  /** ms into the recording; absent for the title. */
  atMs?: number;
  /**
   * The event the line came from (`#N`): set for pages, clicks, console messages and requests once the recording is
   * ready. While it processes, late events can still renumber the others, so its hits point at the moment.
   */
  event?: number;
  snippet: string;
  /** tape://N#E for an event, tape://N/@M:SS for the voiceover or the screen, tape://N/slug for the title. */
  ref: string;
  /** The viewer path that opens the recording at the event (expanded) or the moment. */
  viewerPath: string;
}

export interface SearchResult {
  id: string;
  number?: number;
  title?: string;
  createdAt: string;
  match: SearchMatch;
  /**
   * The lines that hold the query, in time order with the title first; then, best first, the closest line of each
   * window that matched without one (by meaning, or by some of the query's words).
   */
  hits: SearchHit[];
  /** Every matching line; `hits` holds the first 50. */
  totalHits: number;
}

export interface SearchResponse {
  mode: SearchMode;
  /** The local embedding model used for "hybrid". */
  model?: string;
  /** The best `limit` recordings that match, best first. */
  results: SearchResult[];
  /** How many recordings match in all; more than `results` holds when the limit cut them. */
  total: number;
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
