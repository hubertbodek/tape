// Typed access to the daemon's HTTP API. Shapes come from the daemon package, so the two cannot drift.
import { useEffect, useRef } from "react";
import type { AgentStatus, IndexedEvent, RecordingMeta, TitleStatus, TranscriptSegment } from "@tape/daemon/types";

export type { AgentStatus, IndexedEvent, RecordingMeta, TitleStatus, TranscriptSegment };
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
  installAgent: (id: string) => get<AgentStatus>(`/api/agents/${id}/install`, { method: "POST" }),
  titles: () => get<TitleStatus>("/api/titles"),
  pullTitleModel: (model?: string) =>
    get<TitleStatus>("/api/titles/pull", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(model ? { model } : {}),
    }),
  videoUrl: (id: string) => `/api/recordings/${id}/video`,
  posterUrl: (id: string) => `/api/recordings/${id}/poster.jpg`,
};

// On the dev server, `?data=<name>` swaps the daemon for a fixture (src/dev). The branch is dropped from production builds.
const dev = import.meta.env.DEV ? (await import("./dev/data.ts")).withFixtures(daemonApi) : null;
export const api: typeof daemonApi = dev?.api ?? daemonApi;
const fixtureMode = !!dev?.dataset;

/** Calls `onRecording` whenever any recording changes (started, stopped, processed, renamed). */
export function useRecordingStream(onRecording: (meta: RecordingMeta) => void) {
  const handler = useRef(onRecording);
  handler.current = onRecording;
  useEffect(() => {
    if (fixtureMode) return;
    const es = new EventSource("/api/stream");
    es.addEventListener("recording", (e) => handler.current(JSON.parse((e as MessageEvent).data)));
    return () => es.close();
  }, []);
}

/** Calls `onTitles` whenever local title model status or download progress updates. */
export function useTitleStream(onTitles: (status: TitleStatus) => void) {
  const handler = useRef(onTitles);
  handler.current = onTitles;
  useEffect(() => {
    if (fixtureMode) return;
    const es = new EventSource("/api/stream");
    es.addEventListener("titles", (e) => handler.current(JSON.parse((e as MessageEvent).data)));
    return () => es.close();
  }, []);
}
