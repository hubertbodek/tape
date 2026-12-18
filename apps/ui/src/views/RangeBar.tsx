// A time range to hand to an agent: a start and an end picked from the recording's own points (event times, and where
// the voice starts and stops), both shown to the millisecond with the length between them, before the ref is copied.
// Picking is two selects, so a click or the keyboard does it; nothing here needs a drag (WCAG 2.5.7). With no end the
// selection is one moment and copies as one. Tape only finds the span and copies its link: the prompt is the user's.
import { XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectFieldLabel, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { IndexedEvent, TranscriptSegment } from "../api.ts";
import { CopyButton } from "../CopyButton.tsx";
import { preciseClock, spanLength } from "../format.ts";
import { noFocusOnPress, Tip } from "./Player.tsx";
import { isApi, isFailed } from "./TapeStrip.tsx";

/**
 * A selected span of the recording, in ms. No `toMs` is a single moment. The times are the events' own, fractions and
 * all (the app's start time has one), so a seek lands on the event and swapping the ends loses nothing; they round
 * outward, the start down and the end up, only where they are shown and in the ref.
 */
export type TimeRange = { fromMs: number; toMs?: number };
/** A time a range can start or end at. */
export type RangePoint = { ms: number; kind: string; text: string; bad?: boolean };

/** The end select's "no end" choice, and either select's "the playhead" choice: neither is a time. */
const NO_END = -1;
const PLAYHEAD = -2;
/** How far from the playhead R looks for a point to start at. Further away, it starts at the playhead itself. */
const SNAP_MS = 1500;

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

const excerpt = (text: string) => {
  const t = text.trim().replace(/\s+/g, " ");
  return `“${t.length > 48 ? `${t.slice(0, 47)}…` : t}”`;
};

/**
 * The times a range can snap to, in order, one per millisecond: the events the timeline shows (API and failed
 * requests, console errors and warnings, clicks, input, pages) and the start and end of each voice segment.
 */
export function rangePoints(events: IndexedEvent[], transcript: TranscriptSegment[]): RangePoint[] {
  const all: RangePoint[] = [];
  for (const e of events) {
    switch (e.kind) {
      case "network":
        if (isApi(e) || isFailed(e))
          all.push({ ms: e.ms, kind: "network", text: `${e.error ?? e.status ?? "…"} ${e.method} ${shortUrl(e.url)}`, bad: isFailed(e) });
        break;
      case "console":
        if (e.level === "error" || e.level === "warn")
          all.push({ ms: e.ms, kind: e.level, text: e.message.slice(0, 80), bad: e.level === "error" });
        break;
      case "click":
        all.push({ ms: e.ms, kind: "click", text: e.text ? `“${e.text}”` : e.selector });
        break;
      case "input":
        all.push({ ms: e.ms, kind: "input", text: `${e.value} → ${e.selector}` });
        break;
      case "navigation":
        all.push({ ms: e.ms, kind: "nav", text: shortUrl(e.url) });
        break;
      case "tab":
        all.push({ ms: e.ms, kind: "tab", text: e.title || shortUrl(e.url) });
        break;
    }
  }
  for (const s of transcript) {
    all.push({ ms: s.startMs, kind: "voice", text: `starts ${excerpt(s.text)}` });
    all.push({ ms: s.endMs, kind: "voice", text: `ends ${excerpt(s.text)}` });
  }
  all.sort((a, b) => a.ms - b.ms);
  return all.filter((p, i) => i === 0 || p.ms !== all[i - 1]!.ms);
}

type Side = "start" | "end";
/** A time as one end of a range shows it: a start rounds down and an end up, as the ref does. */
const shown = (ms: number, side: Side) => (side === "start" ? Math.floor(ms) : Math.ceil(ms));

/**
 * The playhead as one end of a range: to a tenth of a second, since its milliseconds are wherever the video stopped. A
 * start rounds down and an end up, so the event under the playhead stays inside, and neither goes past the recording.
 */
export function playheadMs(ms: number, side: Side, durationMs: number): number {
  const t = Math.max(0, (side === "start" ? Math.floor : Math.ceil)(ms / 100) * 100);
  return durationMs > 0 ? Math.min(t, durationMs) : t;
}

/** The playhead as the end it becomes next to `other`: the start when it comes first, the end when it comes after. */
function playheadSpan(now: number, other: number | undefined, otherSide: Side, durationMs: number): TimeRange {
  const before = other === undefined ? otherSide === "end" : now < other;
  return spanOf(playheadMs(now, before ? "start" : "end", durationMs), other);
}

/** Where R starts a selection: a point within SNAP_MS of the playhead (snapped), else the playhead itself. */
export function startAt(points: RangePoint[], ms: number, durationMs: number): { ms: number; snapped: boolean } {
  let best: RangePoint | undefined;
  let gap = SNAP_MS;
  for (const p of points) {
    const d = Math.abs(p.ms - ms);
    if (d <= gap) [best, gap] = [p, d];
  }
  return best ? { ms: best.ms, snapped: true } : { ms: playheadMs(ms, "start", durationMs), snapped: false };
}

/** Two times as a range in order; the same time twice is one moment. */
export function spanOf(a: number, b?: number): TimeRange {
  if (b === undefined || a === b) return { fromMs: a };
  return a < b ? { fromMs: a, toMs: b } : { fromMs: b, toMs: a };
}

/** Whether a row (an event at `ms`, or a voice line from `ms` to `end`) falls inside the selection. */
export function isInRange(range: TimeRange | null, ms: number, end = ms): boolean {
  if (!range) return false;
  if (range.toMs === undefined) return Math.floor(ms) <= range.fromMs && range.fromMs <= Math.ceil(end);
  return ms <= range.toMs && end >= range.fromMs;
}

/**
 * The times one end can take. The recording's own start and end are always there, so a recording with no events and no
 * voice still has a range to pick. A current time that is none of them (from a link, or the playhead) is added, or the
 * select would show nothing.
 */
function optionsFor(points: RangePoint[], durationMs: number, current?: number): RangePoint[] {
  const all: RangePoint[] = [{ ms: 0, kind: "start", text: "Recording starts" }, ...points];
  if (durationMs > 0) all.push({ ms: durationMs, kind: "end", text: "Recording ends" });
  if (current !== undefined) all.push({ ms: current, kind: "time", text: "" });
  all.sort((a, b) => a.ms - b.ms || Number(a.kind === "time") - Number(b.kind === "time"));
  return all.filter((p, i) => i === 0 || p.ms !== all[i - 1]!.ms);
}

const optionLabel = (p: RangePoint, side: Side) => `${preciseClock(shown(p.ms, side))} ${p.kind}`;

function PointItem({ p, side }: { p: RangePoint; side: Side }) {
  return (
    <SelectItem value={p.ms} label={optionLabel(p, side)}>
      <span className="type-tag tabular-nums">{preciseClock(shown(p.ms, side))}</span>
      <span className={cn("w-12 shrink-0 type-tag", p.bad ? "text-destructive" : "text-muted-foreground")}>{p.kind}</span>
      <span className={cn("min-w-0 truncate", p.kind === "voice" && "italic")}>{p.text}</span>
    </SelectItem>
  );
}

function PlayheadItem() {
  return (
    <SelectItem value={PLAYHEAD} label="Playhead">
      <span className="text-muted-foreground">At the playhead</span>
    </SelectItem>
  );
}

export function RangeBar({
  range,
  points,
  durationMs,
  readNow,
  rangeRef,
  onChange,
  onClear,
}: {
  range: TimeRange;
  points: RangePoint[];
  durationMs: number;
  /** The video's current time, read when an end is set to the playhead. */
  readNow: () => number;
  /** The ref the copy button writes; none until the recording's meta has loaded. */
  rangeRef?: string;
  /** A new selection, and where to seek to show it (none when it came from the playhead). */
  onChange: (range: TimeRange, seekMs?: number) => void;
  onClear: () => void;
}) {
  const { fromMs, toMs } = range;
  const starts = optionsFor(points, durationMs, fromMs).filter((p) => toMs === undefined || p.ms < toMs);
  const ends = optionsFor(points, durationMs, toMs).filter((p) => p.ms > fromMs);
  const playhead = { value: PLAYHEAD, label: "Playhead" };
  const startItems = [playhead, ...starts.map((p) => ({ value: p.ms, label: optionLabel(p, "start") }))];
  const endItems = [{ value: NO_END, label: "No end" }, playhead, ...ends.map((p) => ({ value: p.ms, label: optionLabel(p, "end") }))];
  const isRange = toMs !== undefined;
  function pickStart(v: number | null) {
    if (v === null) return;
    if (v === PLAYHEAD) return onChange(playheadSpan(readNow(), toMs, "end", durationMs));
    onChange({ fromMs: v, toMs }, v);
  }
  function pickEnd(v: number | null) {
    if (v === null) return;
    if (v === NO_END) return onChange({ fromMs });
    if (v === PLAYHEAD) return onChange(playheadSpan(readNow(), fromMs, "start", durationMs));
    onChange({ fromMs, toMs: v }, v);
  }
  return (
    <div
      role="group"
      aria-label="Time range"
      data-slot="range"
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-t py-2"
    >
      <Select<number> items={startItems} value={fromMs} onValueChange={pickStart}>
        <SelectFieldLabel>Start</SelectFieldLabel>
        <SelectTrigger size="sm" className="max-w-44" onMouseDown={noFocusOnPress}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="w-auto max-w-[min(30rem,var(--available-width))]">
          <PlayheadItem />
          {starts.map((p) => (
            <PointItem key={p.ms} p={p} side="start" />
          ))}
        </SelectContent>
      </Select>
      <Select<number> items={endItems} value={toMs ?? NO_END} onValueChange={pickEnd}>
        <SelectFieldLabel>End</SelectFieldLabel>
        <SelectTrigger size="sm" className="max-w-44" onMouseDown={noFocusOnPress}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="w-auto max-w-[min(30rem,var(--available-width))]">
          <SelectItem value={NO_END} label="No end">
            <span className="text-muted-foreground">No end: copy one moment</span>
          </SelectItem>
          <PlayheadItem />
          {ends.map((p) => (
            <PointItem key={p.ms} p={p} side="end" />
          ))}
        </SelectContent>
      </Select>
      <span className="type-code whitespace-nowrap text-muted-foreground" data-slot="range-length">
        {isRange ? spanLength(shown(toMs, "end") - shown(fromMs, "start")) : "one moment"}
      </span>
      <span className="min-w-0 flex-1 truncate type-code text-muted-foreground max-md:hidden" data-slot="range-ref" title={rangeRef}>
        {rangeRef}
      </span>
      <CopyButton text={rangeRef ?? ""} title={rangeRef} disabled={!rangeRef} size="sm" variant="outline" onMouseDown={noFocusOnPress}>
        {isRange ? "Copy range" : "Copy moment"}
      </CopyButton>
      <Tip label="Clear range" keys={["Esc"]}>
        <Button variant="ghost" size="icon-sm" aria-label="Clear range" onClick={onClear}>
          <XIcon />
        </Button>
      </Tip>
    </div>
  );
}
