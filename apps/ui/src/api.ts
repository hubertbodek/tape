// Typed access to the daemon's HTTP API. Shapes come from the daemon package, so the two cannot drift.
import { useEffect, useRef } from "react";
import type {
  AgentStatus,
  IndexedEvent,
  ModelState,
  RecordingMeta,
  RetentionDays,
  SettingsPatch,
  SetupReport,
  TapeSettings,
  TranscriptSegment,
} from "@tape/daemon/types";

export type {
  AgentStatus,
  IndexedEvent,
  ModelState,
  RecordingMeta,
  RetentionDays,
  SettingsPatch,
  SetupReport,
  TapeSettings,
  TranscriptSegment,
};
export type Recording = RecordingMeta & { link: string };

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
  const body = await res.json();
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

const daemonApi = {
  health: () => get<Health>("/api/health"),
  recordings: () => get<Recording[]>("/api/recordings"),
  recording: (id: string) => get<Recording>(`/api/recordings/${id}`),
  events: (id: string) => get<IndexedEvent[]>(`/api/recordings/${id}/events`),
  transcript: (id: string) => get<TranscriptSegment[]>(`/api/recordings/${id}/transcript`),
  rename: (id: string, title: string) =>
    fetch(`/api/recordings/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) }),
  agents: () => get<AgentList>("/api/agents"),
  setup: () => get<SetupReport>("/api/setup"),
  settings: () => get<TapeSettings>("/api/settings"),
  saveSettings: (patch: SettingsPatch) =>
    get<TapeSettings>("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }),
  /** The daemon's part of Copy Diagnostics, redacted, as plain text. */
  diagnostics: async () => {
    const res = await fetch("/api/diagnostics");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
  downloadModels: () => get<ModelState[]>("/api/models/download", { method: "POST" }),
  pauseModels: () => get<ModelState[]>("/api/models/download", { method: "DELETE" }),
  installAgent: (id: string) => get<AgentStatus>(`/api/agents/${id}/install`, { method: "POST" }),
  videoUrl: (id: string) => `/api/recordings/${id}/video`,
  posterUrl: (id: string) => `/api/recordings/${id}/poster.jpg`,
};

// On the dev server, `?data=<name>` swaps the daemon for a fixture (src/dev). The branch is dropped from production builds.
const dev = import.meta.env.DEV ? (await import("./dev/data.ts")).withFixtures(daemonApi) : null;
export const api: typeof daemonApi = dev?.api ?? daemonApi;
const fixtureMode = !!dev?.dataset;

/** What each named event on /api/stream carries. */
interface StreamEvents {
  recording: RecordingMeta;
  models: ModelState[];
  /** Recordings that left the library: deleted, or moved to the Trash by data retention. */
  removed: { ids: string[] };
}
const STREAM_EVENTS = ["recording", "models", "removed"] as const satisfies (keyof StreamEvents)[];

// One /api/stream per page, shared by every hook. The daemon speaks HTTP/1.1, where a browser opens at
// most six connections per host; a stream per hook would let a couple of open tabs starve the rest.
const listeners = new Map<keyof StreamEvents, Set<(data: unknown) => void>>(STREAM_EVENTS.map((e) => [e, new Set()]));
let stream: EventSource | null = null;

function subscribe<K extends keyof StreamEvents>(event: K, listener: (data: StreamEvents[K]) => void): () => void {
  if (fixtureMode) return () => {};
  if (!stream) {
    stream = new EventSource("/api/stream");
    for (const name of STREAM_EVENTS) {
      stream.addEventListener(name, (e) => {
        const data: unknown = JSON.parse((e as MessageEvent).data);
        for (const l of [...listeners.get(name)!]) l(data);
      });
    }
  }
  const own = listener as (data: unknown) => void;
  listeners.get(event)!.add(own);
  return () => {
    listeners.get(event)!.delete(own);
    if (stream && [...listeners.values()].every((s) => s.size === 0)) {
      stream.close();
      stream = null;
    }
  };
}

function useStream<K extends keyof StreamEvents>(event: K, on: (data: StreamEvents[K]) => void) {
  const handler = useRef(on);
  handler.current = on;
  useEffect(() => subscribe(event, (data) => handler.current(data)), [event]);
}

/** Model download progress, pushed by the daemon while a download runs. */
export function useModelStream(onModels: (models: ModelState[]) => void) {
  useStream("models", onModels);
}

/** Calls `onRecording` whenever any recording changes (started, stopped, processed, renamed). */
export function useRecordingStream(onRecording: (meta: RecordingMeta) => void) {
  useStream("recording", onRecording);
}

/** Calls `onRemoved` when recordings leave the library (Delete, or data retention). */
export function useRemovedStream(onRemoved: (ids: string[]) => void) {
  useStream("removed", (data) => onRemoved(data.ids));
}
