// Typed access to the daemon's HTTP API. Shapes come from the daemon package, so the two cannot drift.
// Components read through the hooks in queries.ts, not through `api` directly.
import type {
  AgentStatus,
  IndexedEvent,
  Machine,
  MachineRoute,
  MachineSetup,
  MachinesView,
  ModelState,
  OcrFrame,
  RecordingKind,
  RecordingMeta,
  RetentionDays,
  SearchHit,
  SearchResponse,
  SearchResult,
  SettingsPatch,
  SetupReport,
  StreamLog,
  TailnetPeer,
  TapeSettings,
  TitleStatus,
  TranscriptSegment,
} from "@tape/daemon/types";

export type {
  AgentStatus,
  IndexedEvent,
  Machine,
  MachineRoute,
  MachineSetup,
  MachinesView,
  ModelState,
  OcrFrame,
  RecordingMeta,
  RetentionDays,
  SearchHit,
  SearchResponse,
  SearchResult,
  SettingsPatch,
  SetupReport,
  StreamLog,
  TailnetPeer,
  TapeSettings,
  TitleStatus,
  TranscriptSegment,
};
export type Recording = RecordingMeta & { link: string; ref: string };

export interface SearchOptions {
  /** At most this many recordings (the daemon's default: 50). */
  limit?: number;
  /** Only recordings or only screenshots. */
  kind?: RecordingKind;
}

export interface Health {
  ok: boolean;
  recording: string | null;
  extensions: { id: string; name: string; kind: string }[];
  /** The git checkout the daemon runs from. */
  checkout?: { path: string; branch?: string; commit?: string };
}

export interface AgentList {
  /** The stdio command every agent runs. */
  server: { command: string; args: string[] };
  agents: AgentStatus[];
}

/** What the daemon answered instead. `link` is where the user can fix it, when there is such a place. */
export class ApiError extends Error {
  readonly link?: string;
  constructor(message: string, link?: string) {
    super(message);
    this.name = "ApiError";
    if (link) this.link = link;
  }
}

async function get<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  // A proxy or a crashed handler can answer with an empty or HTML body: say what failed, not "Unexpected end of JSON input".
  const body: unknown = await res.json().catch(() => {
    if (res.ok) throw new Error(`The daemon sent a response that is not JSON (${path})`);
    return {};
  });
  if (!res.ok) {
    const { error, link } = body as { error?: string; link?: string };
    throw new ApiError(error ?? `HTTP ${res.status} ${res.statusText}`.trim(), link);
  }
  return body as T;
}

// Reads take an AbortSignal, so a request TanStack Query supersedes also stops on the wire.
const daemonApi = {
  health: (signal?: AbortSignal) => get<Health>("/api/health", { signal }),
  recordings: (signal?: AbortSignal) => get<Recording[]>("/api/recordings", { signal }),
  recording: (id: string, signal?: AbortSignal) => get<Recording>(`/api/recordings/${id}`, { signal }),
  events: (id: string, signal?: AbortSignal) => get<IndexedEvent[]>(`/api/recordings/${id}/events`, { signal }),
  transcript: (id: string, signal?: AbortSignal) => get<TranscriptSegment[]>(`/api/recordings/${id}/transcript`, { signal }),
  /**
   * Searches the library: hybrid with a local embedding model, keywords without one (#92). The best `limit` recordings
   * (of `kind` when given), and how many match in all.
   */
  search: (query: string, { limit, kind }: SearchOptions = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams({ q: query });
    if (limit) params.set("limit", String(limit));
    if (kind) params.set("kind", kind);
    return get<SearchResponse>(`/api/search?${params}`, { signal });
  },
  ocr: (id: string, signal?: AbortSignal) => get<OcrFrame[]>(`/api/recordings/${id}/ocr`, { signal }),
  /** What get_recording answers for the recording's ref, in estimated tokens. */
  tokens: (id: string, signal?: AbortSignal) => get<{ tokens: number }>(`/api/recordings/${id}/tokens`, { signal }),
  rename: (id: string, title: string) =>
    get<RecordingMeta>(`/api/recordings/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    }),
  /** Moves the recording to the Trash. The daemon refuses the one still recording. */
  remove: (id: string) => get<{ ok: boolean }>(`/api/recordings/${id}`, { method: "DELETE" }),
  agents: (signal?: AbortSignal) => get<AgentList>("/api/agents", { signal }),
  setup: (signal?: AbortSignal) => get<SetupReport>("/api/setup", { signal }),
  settings: (signal?: AbortSignal) => get<TapeSettings>("/api/settings", { signal }),
  saveSettings: (patch: SettingsPatch) =>
    get<TapeSettings>("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  /** The daemon's part of Copy Diagnostics, redacted, as plain text. */
  diagnostics: async () => {
    const res = await fetch("/api/diagnostics");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
  downloadModels: () => get<ModelState[]>("/api/models/download", { method: "POST" }),
  pauseModels: () => get<ModelState[]>("/api/models/download", { method: "DELETE" }),
  installAgent: (id: string) => get<AgentStatus>(`/api/agents/${id}/install`, { method: "POST" }),
  machines: (signal?: AbortSignal) => get<MachinesView>("/api/machines", { signal }),
  /** Lets a machine read the library. The answer holds its token, which the daemon does not give again. */
  addMachine: (name: string) =>
    get<MachineSetup>("/api/machines", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }),
  removeMachine: (id: string) => get<{ ok: boolean }>(`/api/machines/${id}`, { method: "DELETE" }),
  titles: (signal?: AbortSignal) => get<TitleStatus>("/api/titles", { signal }),
  selectTitleModel: (model: string | null) =>
    get<TitleStatus>("/api/titles/model", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    }),
  pullTitleModel: (model?: string) =>
    get<TitleStatus>("/api/titles/pull", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(model ? { model } : {}),
    }),
  videoUrl: (id: string) => `/api/recordings/${id}/video`,
  /** A screenshot's poster is made again with each save: its `revision` makes an open library fetch the new one. */
  posterUrl: (id: string, revision?: number) => `/api/recordings/${id}/poster.jpg${revision === undefined ? "" : `?v=${revision}`}`,
  /** A screenshot's picture with its annotations. `revision` grows with each save, so an edited picture is fetched again. */
  imageUrl: (id: string, revision = 1) => `/api/recordings/${id}/image.png?v=${revision}`,
};

// On the dev server, `?data=<name>` swaps the daemon for a fixture (src/dev). The branch is dropped from production builds.
const dev = import.meta.env.DEV ? (await import("./dev/data.ts")).withFixtures(daemonApi) : null;
export const api: typeof daemonApi = dev?.api ?? daemonApi;
/** True while a fixture stands in for the daemon: there is no daemon stream to listen to. */
export const fixtureMode = !!dev?.dataset;
