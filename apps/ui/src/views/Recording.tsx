import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { recordingRef } from "@tape/daemon/refs";
import { matchScreenText } from "@tape/daemon/search";
import { CheckIcon, CopyIcon, SearchIcon, XIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Item } from "@/components/ui/item";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Toggle } from "@/components/ui/toggle";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { api, type IndexedEvent, type OcrFrame, type Recording as Meta, type StreamLog, type TranscriptSegment } from "../api.ts";
import { CopyButton } from "../CopyButton.tsx";
import { pasteRef, refMeta, ServerStatus } from "../Upload.tsx";
import { clock, count, durationClock } from "../format.ts";
import { Header } from "../Header.tsx";
import { StatusBadge } from "../StatusBadge.tsx";
import { native } from "../native.ts";
import { RefTokens } from "../RefTokens.tsx";
import { useEvents, useOcr, useRecording, useTranscript, useRename } from "../queries.ts";
import {
  noFocusOnPress,
  RATES,
  ShortcutSheet,
  Tip,
  Transport,
  useHud,
  useIdle,
  usePlayer,
  useView,
  useViewerKeys,
  type KeyMap,
} from "./Player.tsx";
import { clampRange, isInRange, RangeBar, rangePoints, startAt, type TimeRange } from "./RangeBar.tsx";
import { TapeDock } from "./TapeDock.tsx";
import { isApi, TapeStrip } from "./TapeStrip.tsx";
import "./viewer.css";

type Tab = "timeline" | "network" | "console" | "transcript";
type SayRow = {
  kind: "say";
  ms: number;
  end: number;
  text: string;
  index?: undefined;
};
/** A keyframe whose on-screen text (OCR) matches the filter: terminals and native apps have no events to find. */
type ScreenRow = {
  kind: "screen";
  ms: number;
  text: string;
  index?: undefined;
};
type Row = IndexedEvent | SayRow | ScreenRow;

const TABS: { id: Tab; label: string }[] = [
  { id: "timeline", label: "Timeline" },
  { id: "network", label: "Network" },
  { id: "console", label: "Console" },
  { id: "transcript", label: "Transcript" },
];

const failed = (e: Row) => e.kind === "network" && (!!e.error || e.status === 0 || (e.status ?? 0) >= 400);
const isError = (e: Row) => e.kind === "console" && e.level === "error";
const keyOf = (e: Row) => (e.kind === "say" ? `s${e.ms}` : e.kind === "screen" ? `o${e.ms}` : `e${e.index}`);
const canOpen = (e: Row) => e.kind === "network" || e.kind === "console" || e.kind === "click" || e.kind === "input";

// Stable empties, so the memos below do not recompute on every render while the lists load.
const NO_EVENTS: IndexedEvent[] = [];
const NO_SEGMENTS: TranscriptSegment[] = [];
const NO_SCREEN: OcrFrame[] = [];

function rowsFor(tab: Tab, events: IndexedEvent[], transcript: TranscriptSegment[]): Row[] {
  const say: SayRow[] = transcript.map((s) => ({
    kind: "say",
    ms: s.startMs,
    end: s.endMs,
    text: s.text,
  }));
  if (tab === "transcript") return say;
  if (tab === "network") return events.filter((e) => e.kind === "network");
  if (tab === "console") return events.filter((e) => e.kind === "console");
  const tl = events.filter((e) =>
    e.kind === "network" ? isApi(e) || failed(e) : e.kind === "console" ? e.level === "error" || e.level === "warn" : true,
  );
  return [...tl, ...say].sort((a, b) => a.ms - b.ms || (a.kind === "say" ? -1 : 1));
}

export function Recording({ id, atMs, toMs, eventIndex }: { id: string; atMs?: number; toMs?: number; eventIndex?: number }) {
  const video = useRef<HTMLVideoElement>(null);
  const tabList = useRef<HTMLDivElement>(null);
  useScrollEdges(tabList);
  // Meta and transcript load in parallel; events key on ready vs live so finalized #index refs never reuse an in-flight pre-finalization fetch.
  const metaQuery = useRecording(id);
  const meta = metaQuery.data ?? null;
  const eventsQuery = useEvents(id, meta?.status);
  const transcriptQuery = useTranscript(id);
  const events = eventsQuery.data ?? NO_EVENTS;
  const transcript = transcriptQuery.data ?? NO_SEGMENTS;
  const screen = useOcr(id).data ?? NO_SCREEN;
  // The rows, their counts and "Nothing here." wait for both lists (or their failure): voiceover rows interleave with
  // the events by time, so drawing the events first would push rows apart when the transcript lands.
  const loaded = !eventsQuery.isPending && !transcriptQuery.isPending;
  const [tab, setTab] = useState<Tab>("timeline");
  const [needle, setNeedle] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(0);
  const [videoMs, setVideoMs] = useState(0);
  const [sheet, setSheet] = useState(false);
  // The selected time range. A range link (tape://42/@0:10.100-0:10.400) opens with it already selected, at once.
  const linkRange: TimeRange | null = atMs !== undefined && toMs !== undefined && toMs > atMs ? { fromMs: atMs, toMs } : null;
  const [rangeState, setRange] = useState<TimeRange | null>(linkRange);
  const [rangeLink, setRangeLink] = useState(`${atMs}-${toMs}`);
  if (rangeLink !== `${atMs}-${toMs}`) {
    setRangeLink(`${atMs}-${toMs}`);
    setRange(linkRange);
  }
  const points = useMemo(() => rangePoints(events, transcript), [events, transcript]);

  const counts = useMemo(
    () => ({
      timeline: rowsFor("timeline", events, transcript).length,
      network: rowsFor("network", events, transcript).length,
      console: rowsFor("console", events, transcript).length,
      transcript: transcript.length,
    }),
    [events, transcript],
  );
  const stats = useMemo(
    () => ({
      events: counts.timeline,
      failed: events.filter(failed).length,
      errors: events.filter(isError).length,
    }),
    [counts.timeline, events],
  );

  // Voiceover never fails: on Transcript the Failed toggle hides and its state is ignored, so the tab never empties.
  const failedOn = failedOnly && tab !== "transcript";
  // The tab's rows that match the typed filter, before the Failed toggle: what its count counts.
  const typed = useMemo(() => {
    const q = needle.trim().toLowerCase();
    return rowsFor(tab, events, transcript).filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q));
  }, [tab, events, transcript, needle]);
  const failedHere = useMemo(() => typed.filter((e) => failed(e) || isError(e)).length, [typed]);

  const rows = useMemo(() => {
    const q = needle.trim().toLowerCase();
    const matched: Row[] = failedOn ? typed.filter((e) => failed(e) || isError(e)) : typed;
    // Screen text joins the timeline only while filtering: unfiltered, every keyframe would be a row.
    if (!q || tab !== "timeline" || failedOn) return matched;
    const onScreen: ScreenRow[] = matchScreenText(screen, q).map((m) => ({
      kind: "screen",
      ms: m.ms,
      text: m.line,
    }));
    return onScreen.length ? [...matched, ...onScreen].sort((a, b) => a.ms - b.ms) : matched;
  }, [tab, typed, screen, needle, failedOn]);

  // One "current" event: the last one at or before the playhead. Voiceover rows light up while spoken.
  const currentKey = useMemo(() => {
    if (nowMs <= 0) return null;
    let last: Row | null = null;
    for (const e of rows) if (e.kind !== "say" && e.ms <= nowMs) last = e;
    return last ? keyOf(last) : null;
  }, [rows, nowMs]);
  const spoken = transcript.find((s) => nowMs >= s.startMs && nowMs <= s.endMs);

  const readNow = useCallback(() => (video.current?.currentTime ?? 0) * 1000, []);
  const seekTo = useCallback((ms: number) => {
    if (video.current) video.current.currentTime = ms / 1000;
    setNowMs(ms);
  }, []);

  const playable = !!meta && (meta.status === "ready" || meta.status === "processing");
  // Most pages open on a recording that plays, so while meta loads the page takes that shape: the controls, the tape
  // and the panel's buttons hold their space (inert) instead of pushing the panel down when meta arrives.
  const loading = !meta && !metaQuery.isError;
  const shaped = playable || loading;
  // Math.max(...events) overflows the call stack past ~100k arguments; a long recording can have that many events.
  const lastMs = () =>
    Math.max(
      events.reduce((m, e) => Math.max(m, e.ms), 0),
      transcript.reduce((m, s) => Math.max(m, s.endMs), 0),
    );
  // While processing, meta has no duration yet; the video's own keeps the whole clip reachable from the tape.
  const durationMs = meta?.durationMs ?? (videoMs || lastMs());
  const player = usePlayer(video);
  const view = useView();
  const idle = useIdle(view.mode === "full" && !player.paused);
  const [hud, showHud] = useHud();
  const hasAudio = meta?.video?.hasAudio !== false;
  const endMs = () => {
    const v = video.current;
    return v && Number.isFinite(v.duration) ? v.duration * 1000 : durationMs;
  };
  const seekBy = (by: number) => {
    const v = video.current;
    if (v) seekTo(Math.min(endMs(), Math.max(0, v.currentTime * 1000 + by)));
  };
  const playState = () => (video.current?.paused ? "Paused" : "Play");
  // A moment from the playhead copies to the second, as it always has: its milliseconds are wherever the video stopped.
  // A range keeps them (see RangeBar), since its ends are the events picked.
  const copyMoment = useCallback(async () => {
    if (!meta) return false;
    const ms = Math.floor(readNow() / 1000) * 1000;
    const ref = recordingRef(refMeta(meta), { atMs: ms });
    try {
      await native.copy(ref);
      showHud(`Copied @${clock(ms)}`);
      return true;
    } catch {
      toast.error("Could not copy to the clipboard");
      return false;
    }
  }, [meta, readNow, showHud]);

  // The range stays inside the recording: a link can name any time. Its end may reach the last point the End list
  // offers, which can sit a moment past the video's end.
  const limitMs = meta ? Math.max(durationMs, Math.ceil(points.at(-1)?.ms ?? 0)) : 0;
  const range = useMemo(() => clampRange(rangeState, limitMs), [rangeState, limitMs]);
  // Set when the range button is pressed from the keyboard: the range bar's Start takes focus once it is there.
  const focusStart = useRef(false);

  /** Clears the selection. Focus inside the range bar, which goes with it, moves to the button that opens it again. */
  const clearRange = useCallback(() => {
    const fromBar = document.activeElement?.closest("[data-slot=range]");
    setRange(null);
    if (fromBar) document.querySelector<HTMLElement>("[data-slot=transport] [aria-label='Select a range']")?.focus();
  }, []);
  function toggleRange(fromKeyboard = false) {
    if (range) return clearRange();
    const start = startAt(points, readNow(), durationMs);
    focusStart.current = fromKeyboard;
    setRange({ fromMs: start.ms });
    if (start.snapped) seekTo(start.ms);
  }
  const changeRange = useCallback(
    (next: TimeRange, seekMs?: number) => {
      setRange(next);
      if (seekMs !== undefined) seekTo(seekMs);
    },
    [seekTo],
  );
  useEffect(() => {
    if (!range || !focusStart.current) return;
    focusStart.current = false;
    document.querySelector<HTMLElement>("[data-slot=range] [role=combobox]")?.focus();
  }, [range]);
  const rangeRef = range && meta ? recordingRef(refMeta(meta), { atMs: range.fromMs, toMs: range.toMs }) : undefined;

  const keys: KeyMap = {
    " ": () => (player.toggle(), playState()),
    k: () => (player.toggle(), playState()),
    ArrowLeft: () => (seekBy(-5000), "− 5 s"),
    ArrowRight: () => (seekBy(5000), "+ 5 s"),
    j: () => (seekBy(-10_000), "− 10 s"),
    l: () => (seekBy(10_000), "+ 10 s"),
    Home: () => seekTo(0),
    End: () => seekTo(endMs()),
    m: () => {
      if (!hasAudio) return "No audio";
      player.toggleMute();
      return video.current?.muted ? "Muted" : "Sound on";
    },
    ArrowUp: () => volumeBy(0.1),
    ArrowDown: () => volumeBy(-0.1),
    "<": () => rateBy(-1),
    ",": () => rateBy(-1),
    ">": () => rateBy(1),
    ".": () => rateBy(1),
    c: () => (view.toggleCaptions(), view.captions ? "Captions off" : "Captions on"),
    "Shift+c": () => {
      void copyMoment();
    },
    t: view.toggleTheater,
    f: view.toggleFull,
    p: view.togglePanel,
    e: view.toggleTape,
    "-": () => zoomBy(1 / 1.4),
    "+": () => zoomBy(1.4),
    "=": () => zoomBy(1.4),
    "0": () => zoomBy(0),
    "?": () => setSheet((s) => !s),
    r: () => toggleRange(),
    Escape: () => {
      if (range) return clearRange();
      if (view.mode === "full") view.toggleFull();
    },
  };
  function volumeBy(by: number) {
    const v = video.current;
    if (!v || !hasAudio) return "No audio";
    // From mute, ↓ and ↑ step the remembered level and unmute, as the design's prototype does.
    player.changeVolume(v.volume + by);
    return `Volume ${Math.round(v.volume * 100)}%`;
  }
  /** Zoom keys act on the expanded tape only. 0 fits the whole recording. */
  function zoomBy(by: number) {
    if (view.tape !== "expanded") return;
    view.setZoom((z) => (by ? z * by : 1));
  }
  function rateBy(by: -1 | 1) {
    player.stepRate(by);
    return `${video.current?.playbackRate ?? RATES[0]}×`;
  }
  useViewerKeys(playable, keys, showHud);

  // Deep-link time anchor (?at=9000 from tape://42/@0:09): seek once metadata is ready.
  const appliedAt = useRef<string | null>(null);
  useEffect(() => {
    if (!playable || atMs === undefined) return;
    const anchorKey = `${id}@${atMs}`;
    if (appliedAt.current === anchorKey) return;
    const v = video.current;
    if (!v) return;
    const apply = () => {
      appliedAt.current = anchorKey;
      const targetS = Number.isFinite(v.duration) ? Math.min(v.duration, atMs / 1000) : atMs / 1000;
      v.currentTime = Math.max(0, targetS);
      setNowMs(targetS * 1000);
    };
    if (v.readyState >= 1) {
      apply();
      return;
    }
    v.addEventListener("loadedmetadata", apply, { once: true });
    return () => v.removeEventListener("loadedmetadata", apply);
  }, [id, playable, atMs]);

  // Deep-link event anchor (?event=12 or #12 from tape://42#12): seek video once finalized events and metadata are ready.
  const eventsFinalized = meta?.status === "ready" || meta?.status === "failed";
  const appliedEventSeek = useRef<string | null>(null);
  useEffect(() => {
    if (!playable || !eventsFinalized || eventIndex === undefined || !eventsQuery.isSuccess || eventsQuery.isPlaceholderData) return;
    const anchorKey = `${id}#${eventIndex}`;
    if (appliedEventSeek.current === anchorKey) return;
    const ev = events.find((e) => e.index === eventIndex);
    const v = video.current;
    if (!ev || !v) return;
    const targetMs = Math.max(0, ev.ms - 300);
    const apply = () => {
      appliedEventSeek.current = anchorKey;
      const targetS = Number.isFinite(v.duration) ? Math.min(v.duration, targetMs / 1000) : targetMs / 1000;
      v.currentTime = Math.max(0, targetS);
      setNowMs(ev.ms);
    };
    if (v.readyState >= 1) {
      apply();
      return;
    }
    v.addEventListener("loadedmetadata", apply, { once: true });
    return () => v.removeEventListener("loadedmetadata", apply);
  }, [id, playable, eventsFinalized, eventIndex, eventsQuery.isSuccess, eventsQuery.isPlaceholderData, events]);

  // Deep-link event anchor: reveal side panel, clear hiding filters, pick a tab containing the event, and expand detail.
  const appliedEventRow = useRef<string | null>(null);
  const [pendingScrollKey, setPendingScrollKey] = useState<string | null>(null);
  const viewPanel = view.panel;
  const togglePanel = view.togglePanel;
  useEffect(() => {
    if (eventIndex === undefined || !eventsFinalized || !eventsQuery.isSuccess || eventsQuery.isPlaceholderData || !meta) return;
    const anchorKey = `${id}#${eventIndex}`;
    if (appliedEventRow.current === anchorKey) return;
    const ev = events.find((e) => e.index === eventIndex);
    if (!ev) return;
    appliedEventRow.current = anchorKey;

    if (playable && !viewPanel) togglePanel();
    setNeedle("");
    setFailedOnly(false);

    const rowKey = keyOf(ev);
    const inCurrentTab = rowsFor(tab, events, transcript).some((r) => keyOf(r) === rowKey);
    if (!inCurrentTab) {
      const inTimeline = rowsFor("timeline", events, transcript).some((r) => keyOf(r) === rowKey);
      if (inTimeline) setTab("timeline");
      else if (ev.kind === "network") setTab("network");
      else if (ev.kind === "console") setTab("console");
    }
    if (canOpen(ev)) {
      setOpen((prev) => new Set(prev).add(rowKey));
    }
    setPendingScrollKey(rowKey);
  }, [
    id,
    meta,
    playable,
    eventsFinalized,
    eventIndex,
    eventsQuery.isSuccess,
    eventsQuery.isPlaceholderData,
    events,
    transcript,
    tab,
    viewPanel,
    togglePanel,
  ]);

  // A range link scrolls the side panel to the range's first row once the rows are in (an event anchor wins).
  const appliedRangeRow = useRef<string | null>(null);
  useEffect(() => {
    if (!loaded || atMs === undefined || toMs === undefined || toMs <= atMs || eventIndex !== undefined) return;
    const anchorKey = `${id}@${atMs}-${toMs}`;
    if (appliedRangeRow.current === anchorKey) return;
    const first = rows.find((r) => isInRange({ fromMs: atMs, toMs }, r.ms, r.kind === "say" ? r.end : r.ms));
    if (!first) return;
    appliedRangeRow.current = anchorKey;
    setPendingScrollKey(keyOf(first));
  }, [id, loaded, atMs, toMs, eventIndex, rows]);

  // Scroll the focused deep-link row into view once the panel and target tab have rendered it.
  useEffect(() => {
    if (!pendingScrollKey || (playable && !viewPanel)) return;
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => {
        const row = document.querySelector<HTMLElement>(`.v-panel [data-key="${pendingScrollKey}"]`);
        if (!row?.closest("[role=tabpanel]")) return;
        scrollRowTo(row, 0.25);
        setPendingScrollKey(null);
      });
    });
    return () => {
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
    };
  }, [pendingScrollKey, playable, viewPanel, tab, rows]);

  // While playing, keep the current row in view in the side panel (its own scroll, never the page).
  // A hidden panel has no layout to scroll: catch up when it opens again.
  useEffect(() => {
    if (player.paused || !currentKey || (playable && !viewPanel)) return;
    const row = document.querySelector<HTMLElement>(`.v-panel [data-key="${currentKey}"]`);
    const box = row?.closest<HTMLElement>("[role=tabpanel]");
    if (!row || !box) return;
    const top = rowTop(row, box);
    if (top < box.scrollTop + 20 || top > box.scrollTop + box.clientHeight - 80) return scrollRowTo(row, 0.3);
  }, [currentKey, player.paused, playable, viewPanel]);

  const seek = useCallback((e: Row) => {
    if (video.current) video.current.currentTime = Math.max(0, e.ms / 1000 - 0.3);
    if (canOpen(e)) {
      const key = keyOf(e);
      setOpen((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        return next;
      });
    }
  }, []);

  // Precompute shareable row refs only once processing is ready AND finalized events have loaded,
  // so a ready meta never exposes pre-finalized #index refs from an earlier or in-flight fetch.
  const rowRefs = useMemo(() => {
    const map = new Map<string, string>();
    if (!meta || meta.status !== "ready" || !eventsQuery.isSuccess || eventsQuery.isPlaceholderData || eventsQuery.isFetching) return map;
    for (const e of rows) {
      map.set(
        keyOf(e),
        e.kind === "say" || e.kind === "screen"
          ? recordingRef(refMeta(meta), { atMs: e.ms })
          : recordingRef(refMeta(meta), { eventIndex: e.index }),
      );
    }
    return map;
  }, [meta, rows, eventsQuery.isSuccess, eventsQuery.isPlaceholderData, eventsQuery.isFetching]);

  if (metaQuery.isError && !meta) {
    return (
      <>
        <title>Recording unavailable · Tape</title>
        <Header />
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Recording unavailable</EmptyTitle>
            <EmptyDescription>{metaQuery.error.message}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </>
    );
  }

  const title = meta?.title || "Untitled recording";
  // The stage takes the recording's shape before the video's metadata arrives, so nothing below it jumps.
  // Without one, 16:10 is the shape of a Mac display, which is what Tape records.
  const ratio = meta?.video?.width && meta.video.height ? meta.video.width / meta.video.height : 16 / 10;
  const tape = shaped ? view.tape : "tracks";
  // Over the picture in full screen the controls use the dark tokens, whatever the theme.
  const floating = view.mode === "full" && tape !== "expanded";
  return (
    <div
      className="viewer"
      data-mode={view.mode}
      data-panel={!shaped || view.panel ? 1 : 0}
      data-tape={tape}
      data-idle={idle || undefined}
      style={{ "--ratio": ratio } as CSSProperties}
    >
      <title>{meta ? `${meta.title || "Recording"} · Tape` : "Tape"}</title>
      <div className="v-hdr">
        <Header>
          {view.mode === "theater" && meta ? (
            <span className="flex min-w-0 items-baseline gap-3">
              <b className="truncate type-heading">{title}</b>
              <Facts meta={meta} short className="max-w-1/2 shrink-0 max-lg:hidden" />
            </span>
          ) : (
            // The recording's ref and its facts: what it is, when it was made and how. The title row below stays the title's.
            <span className="flex min-w-0 items-baseline gap-3">
              <span className="min-w-0 truncate type-code text-muted-foreground max-sm:hidden" title={meta ? pasteRef(meta) : undefined}>
                {meta ? recordingRef(refMeta(meta)) : id}
              </span>
              {meta && <Facts meta={meta} className="min-w-0 max-md:hidden" />}
            </span>
          )}
          <span className="flex-1" />
          {meta && meta.status !== "ready" && <StatusBadge status={meta.status} compact />}
          {meta && <RefTokens meta={meta} />}
          <CopyButton
            text={meta ? pasteRef(meta) : ""}
            title={meta ? pasteRef(meta) : undefined}
            disabled={!meta}
            onMouseDown={noFocusOnPress}
          >
            Copy ref<span className="max-sm:hidden"> for agent</span>
          </CopyButton>
        </Header>
      </div>

      <div className="v-title flex flex-col gap-3">
        {meta ? <TitleInput meta={meta} /> : <TitleSkeleton />}
        {meta && <ServerStatus rec={meta} />}
        {meta?.status === "failed" && (
          <Alert variant="destructive">
            <AlertTitle>This recording failed</AlertTitle>
            <AlertDescription className="wrap-anywhere">{meta.error || "The daemon did not record a reason."}</AlertDescription>
          </Alert>
        )}
        {meta?.transcript?.status === "failed" && meta.transcript.error && (
          <Alert>
            <AlertTitle>Transcription failed</AlertTitle>
            <AlertDescription className="wrap-anywhere">{meta.transcript.error}</AlertDescription>
          </Alert>
        )}
        {meta?.status === "recording" && (
          <div className="flex min-h-48 items-center justify-center rounded-lg border border-dashed p-6 text-center type-body-sm text-muted-foreground">
            Recording in progress. The video appears here when it stops.
          </div>
        )}
      </div>

      {/* An empty stage while meta loads, so the picture does not push in when it arrives. */}
      {!meta && (
        <div className="v-stage" aria-hidden="true">
          <div className="v-video" />
        </div>
      )}
      {playable && (
        <section className="v-stage" aria-label="Recording" onClick={(e) => !(e.target as Element).closest(".v-topbar") && player.toggle()}>
          <div className="v-video">
            <video
              ref={video}
              preload="metadata"
              playsInline
              src={api.videoUrl(id)}
              poster={api.posterUrl(id)}
              onTimeUpdate={(e) => setNowMs(e.currentTarget.currentTime * 1000)}
              onDurationChange={(e) => Number.isFinite(e.currentTarget.duration) && setVideoMs(e.currentTarget.duration * 1000)}
              {...player.videoProps}
            />
            {view.captions && spoken && (
              <div className="v-caption dark type-body" data-slot="caption">
                {spoken.text}
              </div>
            )}
          </div>
          <div className="v-topbar dark">
            <b className="truncate type-heading">{title}</b>
            {meta && <Facts meta={meta} short className="max-w-1/2 shrink-0 max-md:hidden" />}
            <span className="flex-1" />
            <Button variant="ghost" size="sm" onMouseDown={noFocusOnPress} onClick={view.toggleFull}>
              Exit full screen <Kbd>Esc</Kbd>
            </Button>
          </div>
          {hud && (
            <div className="v-hud dark type-counter" role="status" data-slot="hud">
              {hud}
            </div>
          )}
        </section>
      )}

      {shaped && (
        <div className={cn("v-ctl", floating && "dark")} inert={loading}>
          <Transport
            player={player}
            view={view}
            nowMs={nowMs}
            durationMs={durationMs}
            hasAudio={hasAudio}
            stats={stats}
            momentRef={meta ? recordingRef(refMeta(meta), { atMs: Math.floor(nowMs / 1000) * 1000 }) : undefined}
            onCopyMoment={meta ? copyMoment : undefined}
            ranging={!!range}
            onRange={toggleRange}
          />
          {range && (
            <RangeBar
              range={range}
              points={points}
              durationMs={durationMs}
              readNow={readNow}
              rangeRef={rangeRef}
              onChange={changeRange}
              onClear={clearRange}
            />
          )}
          {tape !== "expanded" && (
            <TapeStrip
              variant={tape}
              durationMs={durationMs}
              events={events}
              transcript={transcript}
              nowMs={nowMs}
              playing={!player.paused}
              readNow={readNow}
              range={range}
              onSeek={seekTo}
            />
          )}
        </div>
      )}

      <aside className="v-panel" aria-label="Events panel">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="min-h-0 flex-1 gap-0">
          <div className="flex h-10 shrink-0 items-center border-b pr-1.5">
            <TabsList
              ref={tabList}
              variant="line"
              aria-label="Events"
              className="h-10! min-w-0 flex-1 justify-start overflow-x-auto overflow-y-hidden px-2.5 [scrollbar-width:none]"
            >
              {TABS.map((t) => (
                // Equal widths: a count arriving or growing does not push the other tabs along.
                <TabsTrigger key={t.id} value={t.id} className="flex-1">
                  {t.label}
                  {loaded && counts[t.id] > 0 && <span className="type-tag text-muted-foreground">{count(counts[t.id])}</span>}
                </TabsTrigger>
              ))}
            </TabsList>
            {shaped && (
              <Tip label="Hide side panel" keys={["P"]}>
                <Button variant="ghost" size="icon-sm" aria-label="Hide side panel" disabled={loading} onClick={view.togglePanel}>
                  <XIcon />
                </Button>
              </Tip>
            )}
          </div>
          <div className="flex gap-2 border-b p-2.5">
            <InputGroup className="min-w-0 flex-1">
              <InputGroupInput
                aria-label="Filter events"
                placeholder="Filter…"
                value={needle}
                onChange={(e) => setNeedle(e.target.value)}
              />
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
            </InputGroup>
            {/* Shown while the recording has any failure, even when this tab or the filter has none: it may be on. */}
            {tab !== "transcript" && (stats.failed > 0 || stats.errors > 0) && (
              <Toggle variant="destructive" pressed={failedOnly} onMouseDown={noFocusOnPress} onPressedChange={setFailedOnly}>
                Failed {count(failedHere)}
              </Toggle>
            )}
          </div>
          {TABS.map((t) => (
            <TabsContent key={t.id} value={t.id} className="min-h-0 overflow-auto">
              {t.id === tab && loaded && rows.length === 0 && (
                <Empty>
                  <EmptyHeader>
                    <EmptyDescription className="wrap-anywhere">
                      {needle.trim() || failedOn
                        ? `No ${failedOn ? "failed " : ""}${t.label.toLowerCase()} events${needle.trim() ? ` match “${needle.trim()}”` : ""}.`
                        : "Nothing here."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
              {t.id === tab &&
                loaded &&
                rows.map((e, i) => {
                  const key = keyOf(e);
                  const now = e.kind === "say" ? nowMs >= e.ms && nowMs < e.end : key === currentKey;
                  return (
                    <EventRow
                      key={key}
                      e={e}
                      eager={i < EAGER_ROWS}
                      rowRef={rowRefs.get(key)}
                      now={now}
                      inRange={isInRange(range, e.ms, e.kind === "say" ? e.end : e.ms)}
                      open={open.has(key)}
                      onSeek={seek}
                    />
                  );
                })}
            </TabsContent>
          ))}
        </Tabs>
      </aside>

      {shaped && tape === "expanded" && (
        <TapeDock
          durationMs={durationMs}
          events={events}
          transcript={transcript}
          nowMs={nowMs}
          playing={!player.paused}
          readNow={readNow}
          zoom={view.zoom}
          stats={stats}
          onZoom={view.setZoom}
          follow={view.follow}
          onFollow={view.setFollow}
          range={range}
          onSeek={seekTo}
          onCollapse={view.toggleTape}
        />
      )}
      <ShortcutSheet open={sheet} onOpenChange={setSheet} />
    </div>
  );
}

/** More rows than the tallest panel shows at 31px each; past them, content-visibility skips the rest. */
const EAGER_ROWS = 40;

/** Where `row` starts in its panel's scrolled content. */
function rowTop(row: HTMLElement, box: HTMLElement): number {
  return row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
}

/**
 * Scrolls the side panel's list (never the page) so `row` sits `at` (0–1) of the way down it. Rows off screen skip
 * layout (content-visibility) at a 31px guess, so the row moves once the rows around it render: aim again for a few
 * frames until it holds still. Returns a cancel.
 */
function scrollRowTo(row: HTMLElement, at: number): () => void {
  const box = row.closest<HTMLElement>("[role=tabpanel]");
  let frame = 0;
  let tries = 0;
  const aim = () => {
    if (!box || !row.isConnected) return;
    const want = Math.max(0, rowTop(row, box) - box.clientHeight * at);
    if (Math.abs(box.scrollTop - want) < 1) return;
    box.scrollTop = want;
    if (++tries < 5) frame = requestAnimationFrame(aim);
  };
  aim();
  return () => cancelAnimationFrame(frame);
}

/** The title field, at its loaded height. */
function TitleSkeleton() {
  return (
    <div className="flex h-[calc(1.75rem+2px)] items-center" aria-hidden="true">
      <Skeleton className="h-5 w-2/3 max-w-96" />
    </div>
  );
}

function TitleInput({ meta }: { meta: Meta }) {
  const rename = useRename(meta.id);
  const saved = meta.title ?? "";
  // Only an edit in progress lives here. Otherwise the field shows the cached title, so a rename made elsewhere
  // (an agent, another window) appears as it lands. The draft stays until the save settles, so the field never
  // flashes the old title.
  const [draft, setDraft] = useState<string | null>(null);
  function commit() {
    if (draft === null || draft === saved) return setDraft(null);
    const title = draft;
    rename.mutate(title, {
      onSuccess: () => toast.success("Title saved"),
      onError: (err) => toast.error(`Title not saved: ${err.message}`),
      // A new edit started while this one saved keeps its draft.
      onSettled: () => setDraft((d) => (d === title ? null : d)),
    });
  }
  // One line that never scrolls at rest: a title too long for it ends in an ellipsis, and the pointer on it shows the
  // whole title. Focus scrolls the text sideways like any field, so the end can be edited.
  const value = draft ?? saved;
  const field = useRef<HTMLInputElement>(null);
  return (
    <Tooltip
      onOpenChange={(open, details) => {
        const el = field.current;
        if (open && (!el || el === document.activeElement || el.scrollWidth <= el.clientWidth)) details.cancel();
      }}
    >
      {/* The trigger is a wrapper: the tooltip makes its trigger a button, and this field has to stay a text field. */}
      <TooltipTrigger render={<div className="min-w-0" />}>
        <Input
          ref={field}
          aria-label="Recording title"
          placeholder="Untitled recording"
          dir="auto"
          // oxlint-disable-next-line shadcn/no-restyle -- the title edits in place: it reads as the heading until hovered or focused
          className="-ml-2 h-[calc(1lh+0.25rem+2px)] w-[calc(100%+0.5rem)] truncate border-transparent bg-transparent px-2 py-0.5 type-title! not-focus-visible:not-hover:shadow-none hover:border-input md:type-title! dark:bg-transparent"
          maxLength={200}
          value={value}
          onFocus={() => setDraft((d) => d ?? saved)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start" className="max-w-md">
        {value}
      </TooltipContent>
    </Tooltip>
  );
}

/** Marks a sideways scroller with `data-more-start` / `data-more-end` while there is more to scroll to, so CSS can fade that edge. */
function useScrollEdges(ref: { current: HTMLElement | null }) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      el.toggleAttribute("data-more-start", el.scrollLeft > 1);
      el.toggleAttribute("data-more-end", el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    };
    const ro = new ResizeObserver(update);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    el.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [ref]);
}

function Facts({ meta, short, className }: { meta: Meta; short?: boolean; className?: string }) {
  const f: string[] = [
    new Date(meta.createdAt).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }),
  ];
  if (meta.durationMs != null) f.push(durationClock(meta.durationMs));
  if (meta.video?.width) f.push(`${meta.video.width}×${meta.video.height}`);
  f.push(meta.video?.hasAudio ? "mic" : "no audio");
  const tr = meta.transcript;
  if (tr?.status === "done" && tr.language) f.push(tr.language);
  else if (tr?.status) f.push(`transcript ${tr.status}`);
  if (!short && meta.sources?.length) f.push(meta.sources.map((s) => s.name).join(", "));
  return (
    <div
      className={cn(
        // One line: a fact that doesn't fit drops whole onto a hidden second line.
        "flex h-[1lh] flex-wrap gap-x-2 overflow-hidden type-tag text-muted-foreground",
        className,
      )}
      data-slot="facts"
    >
      {f.map((x, i) => (
        <span key={x} className="whitespace-nowrap">
          {i > 0 && <span className="mr-2">·</span>}
          {x}
        </span>
      ))}
    </div>
  );
}

function EventCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy(ev: MouseEvent) {
    ev.stopPropagation();
    try {
      await native.copy(text);
    } catch {
      toast.error("Could not copy to the clipboard");
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <span className="absolute top-1 right-1.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
      <Button
        size="icon-xs"
        aria-label={`Copy ${text}`}
        title={`Copy ${text}`}
        variant="secondary"
        onMouseDown={noFocusOnPress}
        onClick={copy}
      >
        {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      </Button>
    </span>
  );
}

const EventRow = memo(function EventRow({
  e,
  eager,
  rowRef,
  now,
  inRange,
  open,
  onSeek,
}: {
  e: Row;
  /** One of the first rows, which open on screen: laid out at once, not at the 31px guess. */
  eager: boolean;
  rowRef?: string;
  now: boolean;
  /** Inside the selected time range. */
  inRange: boolean;
  open: boolean;
  onSeek: (e: Row) => void;
}) {
  const tone =
    e.kind === "say"
      ? "text-foreground"
      : failed(e) || (e.kind === "console" && e.level === "error")
        ? "text-destructive"
        : e.kind === "console" && e.level === "warn"
          ? "text-warning"
          : "text-muted-foreground";
  return (
    // content-visibility skips layout and paint for rows off screen: a long recording has thousands of them. The first
    // rows skip it: they open on screen, and laid out at the 31px guess first they would push the rest down a frame later.
    <div
      data-event={e.kind}
      data-key={keyOf(e)}
      data-ref={rowRef}
      data-in-range={inRange || undefined}
      className={cn(
        "group relative border-b",
        !eager && "[contain-intrinsic-size:auto_31px] [content-visibility:auto]",
        // The range's edge on the right: the left edge is the playhead's ("now").
        inRange && "bg-foreground/5 after:absolute after:inset-y-0 after:right-0 after:w-0.5 after:bg-foreground/60",
        now && "bg-record/10 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-record",
      )}
    >
      <Item
        size="xs"
        render={
          <button
            type="button"
            draggable={!!rowRef}
            onDragStart={(ev) => {
              if (!rowRef) return;
              ev.dataTransfer.setData("text/plain", rowRef);
              ev.dataTransfer.setData("text/uri-list", rowRef);
              ev.dataTransfer.effectAllowed = "copy";
            }}
            aria-expanded={canOpen(e) ? open : undefined}
            onMouseDown={(ev) => {
              // Do not call preventDefault() on a draggable row: WebKit (WKWebView) suppresses dragstart when mousedown is cancelled.
              // Blur any focused editor (e.g. title) so edits save, and drop button focus on click so Space stays with the player.
              if (!rowRef) {
                noFocusOnPress(ev);
              } else if (document.activeElement instanceof HTMLElement && document.activeElement !== ev.currentTarget) {
                document.activeElement.blur();
              }
            }}
            onClick={(ev) => {
              ev.currentTarget.blur();
              onSeek(e);
            }}
          />
        }
        // oxlint-disable-next-line shadcn/no-restyle -- a dense, borderless event row: three grid columns and room for the copy button
        className="grid grid-cols-[52px_62px_minmax(0,1fr)] items-baseline gap-1.5 border-0 py-1.5 pr-8 pl-2.5 text-left hover:bg-muted"
      >
        <span className="type-tag text-muted-foreground" title={e.index != null ? `#${e.index}` : undefined}>
          {clock(e.ms)}
        </span>
        <span className={cn("truncate type-tag", tone)} title={kindTitle(e)}>
          {kindLabel(e)}
        </span>
        {/* Clamped: the full URL, message or selector is one click away in the detail below. */}
        <span className={cn("type-body-sm wrap-anywhere", e.kind === "say" ? "italic" : canOpen(e) && !open && "line-clamp-3")}>
          <Summary e={e} />
        </span>
      </Item>
      {rowRef && <EventCopyButton text={rowRef} />}
      {open && e.kind !== "say" && e.kind !== "screen" && (
        <div className="mx-2.5 mb-2 max-h-[340px] overflow-auto rounded-md border bg-background px-2.5 py-2 type-code whitespace-pre-wrap wrap-anywhere">
          <Detail e={e} />
        </div>
      )}
      {/* The exact link, in sight: events at the same second (a 500 and the error it logs) differ only by it. */}
      {open && rowRef && (
        <div className="mx-2.5 mb-2 flex min-w-0 items-center gap-2" data-slot="event-link">
          {/* type-code, not type-tag: a link is copied as written, so never shown in upper case. */}
          <code className="min-w-0 flex-1 truncate type-code text-muted-foreground" title={rowRef}>
            {rowRef}
          </code>
          <CopyButton text={rowRef} size="xs" variant="outline" onMouseDown={noFocusOnPress}>
            {e.kind === "say" || e.kind === "screen" ? "Copy moment link" : "Copy event link"}
          </CopyButton>
        </div>
      )}
    </div>
  );
});

// Chrome's resource types run up to 18 characters ("cspviolationreport"); the kind column fits about eight.
export const RESOURCE_LABEL: Record<string, string> = {
  document: "page",
  stylesheet: "css",
  eventsource: "sse",
  websocket: "ws",
  cspviolationreport: "csp",
  signedexchange: "sxg",
  preflight: "cors",
  texttrack: "vtt",
};

function kindTitle(e: Row): string | undefined {
  return e.kind === "network" ? (e.stream && e.resourceType === "fetch" ? "fetch (event stream)" : e.resourceType) : undefined;
}

function kindLabel(e: Row): string {
  switch (e.kind) {
    case "say":
      return "voice";
    case "screen":
      return "screen";
    case "network":
      // An event stream read with fetch reads as SSE too; the title keeps "fetch".
      return e.stream && e.resourceType === "fetch" ? "sse" : (RESOURCE_LABEL[e.resourceType] ?? e.resourceType);
    case "console":
      return e.level;
    case "navigation":
      return "nav";
    case "tab":
      return "tab";
    default:
      return e.kind;
  }
}

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname + u.search;
  } catch {
    return url;
  }
}

function Summary({ e }: { e: Row }) {
  switch (e.kind) {
    case "say":
      return <>“{e.text}”</>;
    case "screen":
      return <span className="type-code">{e.text}</span>;
    case "network":
      return (
        <>
          <span className={cn("mr-1.5 type-code", failed(e) ? "text-destructive" : "text-success")}>{e.error ?? e.status ?? "…"}</span>
          {e.method} <span className="type-code">{shortUrl(e.url)}</span>
          {e.stream && (
            <span className="ml-1.5 type-code text-muted-foreground">
              {count(e.stream.total)} {e.stream.total === 1 ? "message" : "messages"}
            </span>
          )}
        </>
      );
    case "console":
      return <>{e.message.slice(0, 400)}</>;
    case "navigation":
      return <span className="type-code">{e.url}</span>;
    case "tab":
      return (
        <>
          {e.initial ? "On " : "Switched to "}
          {e.title ? `“${e.title}” ` : ""}
          <span className="type-code text-muted-foreground">{shortUrl(e.url)}</span>
        </>
      );
    case "click":
      return (
        <>
          {e.text ? `“${e.text}” ` : ""}
          {e.component?.name ? <span className="type-code">{`<${e.component.name}>`} </span> : null}
          <span className="type-code text-muted-foreground">{e.selector}</span>
        </>
      );
    case "input":
      return (
        <>
          {e.value} <span className="type-code text-muted-foreground">→ {e.selector}</span>
        </>
      );
  }
}

function Block({ title, children }: { title: string; children?: ReactNode }) {
  if (children == null || children === "") return null;
  return (
    <>
      <b className="mt-1.5 block type-label text-muted-foreground first:mt-0">{title}</b>
      {children}
    </>
  );
}

const headers = (h?: Record<string, string>) =>
  h && Object.keys(h).length
    ? Object.entries(h)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n")
    : undefined;

function pretty(body?: string) {
  if (!body) return body;
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function status(e: Extract<IndexedEvent, { kind: "network" }>): string {
  if (e.error) return `failed: ${e.error}`;
  // No status and no error: the request was still open when the recording stopped (a stream, a long poll).
  const head = e.status != null ? [e.status, e.statusText].filter(Boolean).join(" ") : "no response before the recording stopped";
  return [head, e.durationMs != null && `${Math.round(e.durationMs)} ms`, e.resourceType].filter(Boolean).join(" · ");
}

type ClickComponent = NonNullable<Extract<IndexedEvent, { kind: "click" }>["component"]>;

/** "BillingCard > SaveButton", outermost first. */
const componentStack = (c?: ClickComponent) => (c?.stack?.length ? c.stack : c?.name ? [c.name] : []).join(" > ") || undefined;

/** "src/views/Billing.tsx:142:9" */
const sourceLabel = (c?: ClickComponent) => {
  const s = c?.source;
  return s ? `${s.file}${s.line ? `:${s.line}${s.column ? `:${s.column}` : ""}` : ""}` : undefined;
};
const ARROW = { in: "↓", out: "↑", info: "·" } as const;
const DIRECTION = { in: "received", out: "sent", info: "connection" } as const;

function closing(log: StreamLog): string {
  if (log.closedAt == null) return "Still open when the recording stopped";
  return ["Closed", log.closeCode, log.closeReason].filter((v) => v != null && v !== "").join(" ");
}

/** An SSE stream's or WebSocket's messages, on the recording clock, with ↓ received and ↑ sent. */
function Messages({ e }: { e: Extract<IndexedEvent, { kind: "network" }> }) {
  const log = e.stream!;
  const title = `Messages (${count(log.total)}${log.dropped ? `, ${count(log.dropped)} past the capture limit not kept` : ""})`;
  return (
    <Block title={title}>
      <ol aria-label="Messages" className="m-0 list-none p-0">
        {log.messages.map((m, i) => (
          <li
            key={i}
            data-dir={m.dir}
            className={cn(
              "grid grid-cols-[52px_14px_minmax(0,1fr)] gap-1 border-b border-dashed py-0.5 last:border-0",
              m.dir === "info" && "text-muted-foreground",
            )}
          >
            <span className="text-muted-foreground">{clock(e.ms + (m.t - e.t))}</span>
            <span aria-label={DIRECTION[m.dir]} title={DIRECTION[m.dir]} className={m.dir === "out" ? "text-primary" : undefined}>
              {ARROW[m.dir]}
            </span>
            <span className="wrap-anywhere">
              {m.event && m.event !== "message" && <b className="mr-1.5 font-medium">{m.event}</b>}
              {m.id && <span className="mr-1.5 text-muted-foreground">id {m.id}</span>}
              {m.data}
              {m.truncated && m.size != null && <span className="ml-1.5 text-muted-foreground">(cut, {count(m.size)} B in all)</span>}
            </span>
          </li>
        ))}
      </ol>
      <span className="mt-1 block text-muted-foreground">{closing(log)}</span>
    </Block>
  );
}

function Detail({ e }: { e: IndexedEvent }) {
  if (e.kind === "network") {
    return (
      <>
        <Block title="URL">{`${e.method} ${e.url}`}</Block>
        <Block title="Status">{status(e)}</Block>
        {e.stream && <Messages e={e} />}
        <Block title="Request body">{pretty(e.requestBody)}</Block>
        <Block title={e.responseBodyTruncated ? "Response body (truncated)" : "Response body"}>{pretty(e.responseBody)}</Block>
        <Block title="Request headers">{headers(e.requestHeaders)}</Block>
        <Block title="Response headers">{headers(e.responseHeaders)}</Block>
      </>
    );
  }
  if (e.kind === "console") {
    return (
      <>
        <Block title="Message">{e.message}</Block>
        <Block title="Stack">{e.stack}</Block>
        <Block title="Page">{e.pageUrl}</Block>
      </>
    );
  }
  return (
    <>
      {e.kind === "click" && <Block title="Component">{componentStack(e.component)}</Block>}
      {e.kind === "click" && <Block title="Source">{sourceLabel(e.component)}</Block>}
      <Block title="Page">{e.pageUrl}</Block>
      {"selector" in e && <Block title="Selector">{e.selector}</Block>}
    </>
  );
}
