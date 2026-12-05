// Typed access to the daemon's HTTP API. Shapes come from the daemon package, so the two cannot drift.
import { useEffect, useRef } from "react";
import type { AgentStatus, IndexedEvent, ModelState, RecordingMeta, SetupReport, TranscriptSegment } from "@tape/daemon/types";

export type { AgentStatus, IndexedEvent, ModelState, RecordingMeta, SetupReport, TranscriptSegment };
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

export const api = {
  health: () => get<Health>("/api/health"),
  recordings: () => get<Recording[]>("/api/recordings"),
  recording: (id: string) => get<Recording>(`/api/recordings/${id}`),
  events: (id: string) => get<IndexedEvent[]>(`/api/recordings/${id}/events`),
  transcript: (id: string) => get<TranscriptSegment[]>(`/api/recordings/${id}/transcript`),
  rename: (id: string, title: string) =>
    fetch(`/api/recordings/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) }),
  agents: () => get<AgentList>("/api/agents"),
  setup: () => get<SetupReport>("/api/setup"),
  downloadModels: () => get<ModelState[]>("/api/models/download", { method: "POST" }),
  pauseModels: () => get<ModelState[]>("/api/models/download", { method: "DELETE" }),
  installAgent: (id: string) => get<AgentStatus>(`/api/agents/${id}/install`, { method: "POST" }),
  videoUrl: (id: string) => `/api/recordings/${id}/video`,
  posterUrl: (id: string) => `/api/recordings/${id}/poster.jpg`,
};

/** Model download progress, pushed by the daemon while a download runs. */
export function useModelStream(onModels: (models: ModelState[]) => void) {
  const handler = useRef(onModels);
  handler.current = onModels;
  useEffect(() => {
    const es = new EventSource("/api/stream");
    es.addEventListener("models", (e) => handler.current(JSON.parse((e as MessageEvent).data)));
    return () => es.close();
  }, []);
}

/** Calls `onRecording` whenever any recording changes (started, stopped, processed, renamed). */
export function useRecordingStream(onRecording: (meta: RecordingMeta) => void) {
  const handler = useRef(onRecording);
  handler.current = onRecording;
  useEffect(() => {
    const es = new EventSource("/api/stream");
    es.addEventListener("recording", (e) => handler.current(JSON.parse((e as MessageEvent).data)));
    return () => es.close();
  }, []);
}
