// Daemon data for components: one TanStack Query cache, kept fresh by one Server-Sent Events connection.
// Components never fetch in an effect. They read a query; the stream says what changed and the cache refetches
// only what is on screen. A refetch cancels the one it replaces, so an older response cannot overwrite a newer one.
import { QueryClient, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { recordingRef } from "@tape/daemon/refs";
import { useEffect } from "react";
import {
  api,
  fixtureMode,
  type Health,
  type ModelState,
  type Recording,
  type RecordingMeta,
  type ServerConnection,
  type ServerMode,
  type SearchOptions,
  type SettingsPatch,
  type SetupReport,
  type TapeSettings,
  type TitleStatus,
  type UploadState,
} from "./api.ts";
import { native, type CaptureHotkey } from "./native.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // The stream marks data stale when it changes, so a cached answer may be shown on the next mount.
      staleTime: 30_000,
      // The daemon is on this Mac: a failure is not a flaky network, and a retry only delays the error.
      retry: false,
    },
  },
});

export const keys = {
  health: ["health"] as const,
  recordings: ["recordings"] as const,
  /** Prefix of everything about one recording: its meta, events and transcript. */
  recording: (id: string) => ["recording", id] as const,
  events: (id: string, phase?: "live" | "final") =>
    phase ? (["recording", id, "events", phase] as const) : (["recording", id, "events"] as const),
  transcript: (id: string) => ["recording", id, "transcript"] as const,
  ocr: (id: string) => ["recording", id, "ocr"] as const,
  tokens: (id: string) => ["recording", id, "tokens"] as const,
  agents: ["agents"] as const,
  setup: ["setup"] as const,
  titles: ["titles"] as const,
  settings: ["settings"] as const,
  server: ["server"] as const,
  serverTokens: ["server", "tokens"] as const,
  /** Prefix of every library search; a recording that changes or leaves invalidates them all. */
  search: (query?: string, opts: SearchOptions = {}) =>
    query === undefined ? (["search"] as const) : (["search", query, opts.kind ?? "all", opts.limit ?? 0] as const),
  /** Asked of the Tape app, not the daemon. */
  captureHotkey: ["native", "captureHotkey"] as const,
};

// Events and transcripts reach 100k rows. Structural sharing would deep-compare them on every refetch,
// and a cache entry nobody shows is dropped after a minute instead of five.
const bulk = { structuralSharing: false, gcTime: 60_000 } as const;

const healthQuery = queryOptions({
  queryKey: keys.health,
  queryFn: ({ signal }) => api.health(signal),
  // Browsers connecting is not on the stream; a hidden tab stops polling.
  refetchInterval: 10_000,
});

const recordingQuery = (id: string) =>
  queryOptions({
    queryKey: keys.recording(id),
    queryFn: ({ signal }) => api.recording(id, signal),
  });

/** Daemon health: which browsers are connected and whether a recording runs. Null while unknown or unreachable. */
export function useHealth(): Health | null {
  const q = useQuery(healthQuery);
  return q.status === "success" ? q.data : null;
}

/** All recordings, newest first. Null while loading; empty when the daemon could not list them. */
export function useRecordings(): Recording[] | null {
  const q = useQuery({
    queryKey: keys.recordings,
    queryFn: ({ signal }) => api.recordings(signal),
  });
  return q.data ?? (q.isError ? [] : null);
}

/** One recording's meta. Pass null to read nothing. */
export function useRecording(id: string | null) {
  const qc = useQueryClient();
  return useQuery({
    ...recordingQuery(id ?? ""),
    enabled: !!id,
    // Opened from the library, the list already holds this meta: the page takes the recording's shape at once
    // (its video's ratio, its status) instead of a 16:10 guess that changes when the fetch answers.
    placeholderData: () => qc.getQueryData<Recording[]>(keys.recordings)?.find((r) => r.id === id),
  });
}

export function useEvents(id: string, status?: RecordingMeta["status"]) {
  const phase = status === "ready" || status === "failed" ? "final" : "live";
  return useQuery({
    queryKey: keys.events(id, phase),
    queryFn: ({ signal }) => api.events(id, signal),
    // Wait for meta so a finalized recording fetches events under its own key,
    // never reusing an in-flight pre-finalization fetch started while still processing.
    enabled: status !== undefined,
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === id ? prev : undefined),
    ...bulk,
  });
}

export function useTranscript(id: string) {
  return useQuery({
    queryKey: keys.transcript(id),
    queryFn: ({ signal }) => api.transcript(id, signal),
    ...bulk,
  });
}

/** Searches the library for `query`; nothing while it is blank. The previous answer stays on screen while the next loads. */
export function useSearch(query: string, opts: SearchOptions = {}) {
  const q = query.trim();
  return useQuery({
    queryKey: keys.search(q, opts),
    queryFn: ({ signal }) => api.search(q, opts, signal),
    enabled: q.length > 0,
    placeholderData: (prev) => prev,
  });
}

/** The text on screen at each keyframe (empty without OCR). Refetched with the recording when processing ends. */
export function useOcr(id: string) {
  return useQuery({
    queryKey: keys.ocr(id),
    queryFn: ({ signal }) => api.ocr(id, signal),
    ...bulk,
  });
}

/**
 * What get_recording answers for the recording's ref, in estimated tokens. Counted once the recording is processed:
 * before that its overview still changes. Refetched with the recording.
 */
export function useRefTokens(id: string, status?: RecordingMeta["status"]) {
  return useQuery({
    queryKey: keys.tokens(id),
    queryFn: ({ signal }) => api.tokens(id, signal),
    enabled: status === "ready",
    select: (d) => d.tokens,
  });
}

/** Agent connections can change outside Tape (a config edited by hand), so each open shows the cache and rechecks. */
export function useAgents() {
  return useQuery({
    queryKey: keys.agents,
    queryFn: ({ signal }) => api.agents(signal),
    staleTime: 0,
  });
}

/**
 * The daemon's setup report: models, extension, tools. Model progress arrives on the stream; pass `poll` where the
 * rest (a browser connecting, a tool installed) should also show while the page is open.
 */
export function useSetupReport({ poll = false } = {}) {
  return useQuery({
    queryKey: keys.setup,
    queryFn: ({ signal }) => api.setup(signal),
    refetchInterval: poll ? 2000 : false,
  });
}

/** Starts or pauses the model download; the daemon answers with the model states, which go straight into the report. */
export function useModelDownload() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: "download" | "pause") => (action === "download" ? api.downloadModels() : api.pauseModels()),
    onSuccess: (models) => setModels(qc, models),
  });
}

/**
 * Writes newer model states, from the stream or the Download button, into the report. A report poll still out was
 * sent before them and would answer with older ones (a failed download showing again after Download was pressed), so
 * it is cancelled first; the next poll asks again.
 */
function setModels(qc: QueryClient, models: ModelState[]) {
  void qc.cancelQueries({ queryKey: keys.setup });
  qc.setQueryData<SetupReport>(keys.setup, (r) => r && { ...r, models });
}

/**
 * Which local engine titles new recordings. Ollama can be installed or started outside Tape (by an agent following
 * the setup prompt), so each open shows the cache and rechecks; pull progress arrives on the stream.
 */
export function useTitles({ enabled = true } = {}) {
  return useQuery({
    queryKey: keys.titles,
    queryFn: ({ signal }) => api.titles(signal),
    staleTime: 0,
    enabled,
  });
}

/** Starts pulling a model into the local Ollama; the daemon answers with the new status, which goes straight into the cache. */
export function useTitleModelPull() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (model?: string) => api.pullTitleModel(model),
    onSuccess: (status) => qc.setQueryData<TitleStatus>(keys.titles, status),
  });
}

/** Saves the preferred Ollama model (or null for Auto) and updates the cached title status immediately. */
export function useSelectTitleModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (model: string | null) => api.selectTitleModel(model),
    onSuccess: (status) => qc.setQueryData<TitleStatus>(keys.titles, status),
  });
}

/** Renames a recording. The new title shows at once and rolls back if the daemon refuses it. */
export function useRename(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (title: string) => api.rename(id, title),
    onMutate: async (title) => {
      await qc.cancelQueries({ queryKey: keys.recording(id), exact: true });
      const previous = qc.getQueryData<Recording>(keys.recording(id));
      // The daemon stores the same: at most 200 characters, and an empty title as none.
      const nextTitle = title.slice(0, 200) || undefined;
      qc.setQueryData<Recording>(keys.recording(id), (m) => {
        if (!m) return m;
        const next = { ...m, title: nextTitle };
        return { ...next, ref: recordingRef(next.upload ? { ...next, number: undefined } : next, { slug: true }) };
      });
      return { previous };
    },
    onError: (_err, _title, ctx) => qc.setQueryData(keys.recording(id), ctx?.previous),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.recording(id), exact: true }),
        qc.invalidateQueries({ queryKey: keys.recordings }),
      ]),
  });
}

/**
 * Moves a recording to the Trash. Its card leaves the list at once and comes back if the daemon refuses; the
 * stream's `removed` event tells every other window.
 */
export function useDeleteRecording() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.remove(id),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: keys.recordings, exact: true });
      const previous = qc.getQueryData<Recording[]>(keys.recordings);
      qc.setQueryData<Recording[]>(keys.recordings, (list) => list?.filter((r) => r.id !== id));
      return { previous };
    },
    onError: (_err, _id, ctx) => qc.setQueryData(keys.recordings, ctx?.previous),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.recordings }),
  });
}

/** Tape's settings (data retention) and the upgrade notice. */
export function useSettings() {
  return useQuery({
    queryKey: keys.settings,
    queryFn: ({ signal }) => api.settings(signal),
  });
}

/**
 * Saves a settings change. The daemon answers with the new settings, which go straight into the cache; recordings a
 * shorter limit moves to the Trash arrive on the stream as `removed`.
 */
export function useSaveSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: SettingsPatch) => api.saveSettings(patch),
    onSuccess: (settings) => qc.setQueryData(keys.settings, settings),
  });
}

/** The app's screenshot shortcut. Only read where the app can answer (canSetCaptureHotkey). */
export function useCaptureHotkey({ enabled = true } = {}) {
  return useQuery({
    queryKey: keys.captureHotkey,
    queryFn: () => native.captureHotkey(),
    enabled,
    // The shortcut only changes through the mutation below.
    staleTime: Infinity,
  });
}

/**
 * Changes the screenshot shortcut: "record" takes the next shortcut typed in the window (Escape keeps the old
 * one), "reset" goes back to the default. The app answers with the shortcut in use, or rejects with why.
 */
export function useChangeCaptureHotkey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: "record" | "reset") => (action === "record" ? native.recordCaptureHotkey() : native.resetCaptureHotkey()),
    onSuccess: (hotkey) => qc.setQueryData<CaptureHotkey | null>(keys.captureHotkey, hotkey),
  });
}

/** The Tape Server this Mac sends to (Settings → Server). Changes arrive on the stream. */
export function useServer() {
  return useQuery({
    queryKey: keys.server,
    queryFn: ({ signal }) => api.server(signal),
  });
}

/** Test & save, or a mode change. The daemon answers with the new connection, which goes straight into the cache. */
export function useSaveServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { url?: string; token?: string; mode?: ServerMode }) => api.saveServer(body),
    onSuccess: (view) => {
      qc.setQueryData<ServerConnection>(keys.server, view);
      // Uploads to this server, left from an earlier connection, show again.
      void qc.invalidateQueries({ queryKey: keys.recordings });
    },
  });
}

/** Forgets the server and what was waiting to go there. */
export function useDisconnectServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.disconnectServer(),
    onSuccess: (view) => {
      qc.setQueryData<ServerConnection>(keys.server, view);
      qc.removeQueries({ queryKey: keys.serverTokens });
      void qc.invalidateQueries({ queryKey: keys.recordings });
    },
  });
}

/** Writes one item's upload state into the list and its page, without refetching either. */
function setUpload(qc: QueryClient, id: string, upload: UploadState | null) {
  const apply = (r: Recording): Recording => {
    const { upload: _old, ...rest } = r;
    return upload ? { ...rest, upload } : rest;
  };
  qc.setQueryData<Recording[]>(keys.recordings, (list) => list?.map((r) => (r.id === id ? apply(r) : r)));
  qc.setQueryData<Recording>(keys.recording(id), (r) => r && apply(r));
}

/** Sends an item to the Tape Server, or tries a failed one again. Progress arrives on the stream. */
export function useSend(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.send(id),
    onSuccess: (upload) => setUpload(qc, id, upload),
  });
}

/** Stops sending an item; it is only on this Mac again. */
export function useCancelSend(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.cancelSend(id),
    onSuccess: () => setUpload(qc, id, null),
  });
}

/** The server's tokens, never their secrets. Asked of the server through the daemon, so each open rechecks. */
export function useServerTokens({ enabled = true } = {}) {
  return useQuery({
    queryKey: keys.serverTokens,
    queryFn: ({ signal }) => api.serverTokens(signal),
    staleTime: 0,
    enabled,
  });
}

/** Mints a read token for another machine. Its secret lives only in the mutation's answer, never in the cache. */
export function useMintToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.mintToken(name),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.serverTokens }),
  });
}

export function useRevokeToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.revokeToken(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.serverTokens }),
  });
}

/** What each daemon stream event changes in the cache. A new event type is one more entry here. */
const STREAM: Record<string, (data: unknown, qc: QueryClient) => void> = {
  // A recording started, stopped, was processed or renamed.
  recording: (data, qc) => {
    const meta = data as RecordingMeta;
    void qc.invalidateQueries({ queryKey: keys.recordings });
    void qc.invalidateQueries({ queryKey: keys.search() });
    void qc.invalidateQueries({ queryKey: keys.recording(meta.id) });
    void qc.invalidateQueries({ queryKey: keys.health });
  },
  // Model download progress, pushed while a download runs.
  models: (data, qc) => setModels(qc, data as ModelState[]),
  // Local title engine status and Ollama pull progress, pushed while a pull runs and when it ends.
  titles: (data, qc) => qc.setQueryData<TitleStatus>(keys.titles, data as TitleStatus),
  // Recordings left the library: deleted, or moved to the Trash by data retention. Their cards go at once.
  removed: (data, qc) => {
    const { ids } = data as { ids: string[] };
    qc.setQueryData<Recording[]>(keys.recordings, (list) => list?.filter((r) => !ids.includes(r.id)));
    void qc.invalidateQueries({ queryKey: keys.recordings });
    void qc.invalidateQueries({ queryKey: keys.search() });
    for (const id of ids) void qc.invalidateQueries({ queryKey: keys.recording(id) });
    // The upgrade notice counts the recordings it will move.
    void qc.invalidateQueries({ queryKey: keys.settings });
  },
  // The search index changed (a recording indexed, renamed or pruned): open searches ask again.
  indexed: (_data, qc) => void qc.invalidateQueries({ queryKey: keys.search() }),
  // Settings saved, from this window or another one.
  settings: (data, qc) => qc.setQueryData(keys.settings, data as TapeSettings),
  // An item's way to the Tape Server: queued, readable, video progress, done, failed; null when it is only on this Mac again.
  upload: (data, qc) => {
    const { id, upload } = data as { id: string; upload: UploadState | null };
    setUpload(qc, id, upload);
  },
  // The Tape Server was connected, switched mode or disconnected, from this window or another one.
  server: (data, qc) => {
    qc.setQueryData<ServerConnection>(keys.server, data as ServerConnection);
    void qc.invalidateQueries({ queryKey: keys.recordings });
  },
};

/**
 * The app's single connection to the daemon's stream; mount it once, at the root. Browsers allow six connections
 * per host across all tabs, and each open EventSource holds one for as long as the page lives.
 */
export function useDaemonStream() {
  const qc = useQueryClient();
  useEffect(() => {
    if (fixtureMode) return;
    const es = new EventSource("/api/stream");
    let connected = false;
    // EventSource reconnects by itself after the daemon restarts. Events sent meanwhile are lost, so refetch everything.
    es.addEventListener("open", () => {
      if (connected) void qc.invalidateQueries();
      connected = true;
    });
    for (const [type, apply] of Object.entries(STREAM)) {
      es.addEventListener(type, (e) => apply(JSON.parse((e as MessageEvent).data), qc));
    }
    return () => es.close();
  }, [qc]);
}
