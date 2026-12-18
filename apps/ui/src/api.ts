// Typed access to the daemon's HTTP API. Shapes come from the daemon package, so the two cannot drift.
// Components read through the hooks in queries.ts, not through `api` directly.
import type {
  AgentStatus,
  IndexedEvent,
  ModelState,
  OcrFrame,
  RecordingKind,
  RecordingMeta,
  RemoteAgentSetup,
  RetentionDays,
  ServerConnection,
  ServerMode,
  ServerToken,
  SearchHit,
  SearchResponse,
  SearchResult,
  SettingsPatch,
  SetupReport,
  StreamLog,
  TapeSettings,
  TitleStatus,
  TranscriptSegment,
  UploadState,
} from "@tape/daemon/types";

export type {
  AgentStatus,
  IndexedEvent,
  ModelState,
  OcrFrame,
  RecordingMeta,
  RemoteAgentSetup,
  RetentionDays,
  ServerConnection,
  ServerMode,
  ServerToken,
  SearchHit,
  SearchResponse,
  SearchResult,
  SettingsPatch,
  SetupReport,
  StreamLog,
  TapeSettings,
  TitleStatus,
  TranscriptSegment,
  UploadState,
};
/** A library item as the daemon answers: `upload` once it was sent to a Tape Server (absent: only on this Mac). */
export type Recording = RecordingMeta & { link: string; ref: string; upload?: UploadState };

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

async function get<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  // A proxy or a crashed handler can answer with an empty or HTML body: say what failed, not "Unexpected end of JSON input".
  const body: unknown = await res.json().catch(() => {
    if (res.ok) throw new Error(`The daemon sent a response that is not JSON (${path})`);
    return {};
  });
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status} ${res.statusText}`.trim());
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
  /** The Tape Server this Mac sends to. Never carries the token. */
  server: (signal?: AbortSignal) => get<ServerConnection>("/api/server", { signal }),
  /** Test & save (url and token), or a mode change. */
  saveServer: (body: { url?: string; token?: string; mode?: ServerMode }) =>
    get<ServerConnection>("/api/server", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  disconnectServer: () => get<ServerConnection>("/api/server", { method: "DELETE" }),
  /** Sends an item to the Tape Server (also Retry). */
  send: (id: string) => get<UploadState>(`/api/recordings/${id}/send`, { method: "POST" }),
  /** Stops sending an item and removes what reached the server. */
  cancelSend: (id: string) => get<{ ok: boolean }>(`/api/recordings/${id}/send`, { method: "DELETE" }),
  serverTokens: (signal?: AbortSignal) => get<ServerToken[]>("/api/server/tokens", { signal }),
  /** A read token for another machine, with each agent's setup. The secret is in this answer only. */
  mintToken: (name: string) =>
    get<RemoteAgentSetup>("/api/server/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }),
  revokeToken: (id: string) => get<{ ok: boolean }>(`/api/server/tokens/${id}`, { method: "DELETE" }),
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
