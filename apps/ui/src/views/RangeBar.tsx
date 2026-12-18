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

/** A selected span of the recording, in ms. No `toMs` is a single moment. */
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

/** The playhead as a range end: to a tenth of a second, since its milliseconds are wherever the video stopped. */
export const playheadMs = (ms: number) => Math.max(0, Math.round(ms / 100) * 100);

/** Where R starts a selection: a point within SNAP_MS of the playhead (snapped), else the playhead itself. */
export function startAt(points: RangePoint[], ms: number): { ms: number; snapped: boolean } {
  let best: RangePoint | undefined;
  let gap = SNAP_MS;
  for (const p of points) {
    const d = Math.abs(p.ms - ms);
    if (d <= gap) [best, gap] = [p, d];
  }
  return best ? { ms: Math.floor(best.ms), snapped: true } : { ms: playheadMs(ms), snapped: false };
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
 * The times one end can take, in whole milliseconds: a start rounds down and an end up, so an event whose time has a
 * fraction (the app's start time has one) stays inside the range. The recording's own start and end are always there,
 * so a recording with no events and no voice still has a range to pick. A current time that is none of them (from a
 * link, or the playhead) is added, or the select would show nothing.
 */
function optionsFor(points: RangePoint[], side: "start" | "end", durationMs: number, current?: number): RangePoint[] {
  const round = side === "start" ? Math.floor : Math.ceil;
  const all: RangePoint[] = [{ ms: 0, kind: "start", text: "Recording starts" }, ...points.map((p) => ({ ...p, ms: round(p.ms) }))];
  if (durationMs > 0) all.push({ ms: Math.round(durationMs), kind: "end", text: "Recording ends" });
  if (current !== undefined) all.push({ ms: current, kind: "time", text: "" });
  all.sort((a, b) => a.ms - b.ms || Number(a.kind === "time") - Number(b.kind === "time"));
  return all.filter((p, i) => i === 0 || p.ms !== all[i - 1]!.ms);
}

const optionLabel = (p: RangePoint) => `${preciseClock(p.ms)} ${p.kind}`;

function PointItem({ p }: { p: RangePoint }) {
  return (
    <SelectItem value={p.ms} label={optionLabel(p)}>
      <span className="type-tag tabular-nums">{preciseClock(p.ms)}</span>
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
  const starts = optionsFor(points, "start", durationMs, fromMs).filter((p) => toMs === undefined || p.ms < toMs);
  const ends = optionsFor(points, "end", durationMs, toMs).filter((p) => p.ms > fromMs);
  const playhead = { value: PLAYHEAD, label: "Playhead" };
  const startItems = [playhead, ...starts.map((p) => ({ value: p.ms, label: optionLabel(p) }))];
  const endItems = [{ value: NO_END, label: "No end" }, playhead, ...ends.map((p) => ({ value: p.ms, label: optionLabel(p) }))];
  const isRange = toMs !== undefined;
  function pickStart(v: number | null) {
    if (v === null) return;
    if (v === PLAYHEAD) return onChange(spanOf(playheadMs(readNow()), toMs));
    onChange({ fromMs: v, toMs }, v);
  }
  function pickEnd(v: number | null) {
    if (v === null) return;
    if (v === NO_END) return onChange({ fromMs });
    if (v === PLAYHEAD) return onChange(spanOf(fromMs, playheadMs(readNow())));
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
            <PointItem key={p.ms} p={p} />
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
            <PointItem key={p.ms} p={p} />
          ))}
        </SelectContent>
      </Select>
      <span className="type-code whitespace-nowrap text-muted-foreground" data-slot="range-length">
        {isRange ? spanLength(toMs - fromMs) : "one moment"}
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
