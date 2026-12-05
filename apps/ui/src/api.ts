// Typed access to the daemon's HTTP API. Shapes come from the daemon package, so the two cannot drift.
import { useEffect, useRef } from "react";
import type { IndexedEvent, RecordingMeta, TranscriptSegment } from "@tape/daemon/types";

export type { IndexedEvent, RecordingMeta, TranscriptSegment };
export type Recording = RecordingMeta & { link: string };

export interface Health {
  ok: boolean;
  recording: string | null;
  extensions: { id: string; name: string; kind: string }[];
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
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
  videoUrl: (id: string) => `/api/recordings/${id}/video`,
  posterUrl: (id: string) => `/api/recordings/${id}/poster.jpg`,
};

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
