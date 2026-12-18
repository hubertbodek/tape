// A time range to hand to an agent: a start and an end picked from the recording's own points (event times, and where
// the voice starts and stops), both shown to the millisecond with the length between them, before the ref is copied.
// Picking is two selects, so a click or the keyboard does it; nothing here needs a drag (WCAG 2.5.7). With no end the
// selection is one moment and copies as one. Tape only finds the span and copies its link: the prompt is the user's.
import { XIcon } from "lucide-react";
import { memo, useMemo, useRef, useState, type CSSProperties, type UIEvent } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectFieldLabel, SelectItem, SelectList, SelectTrigger, SelectValue } from "@/components/ui/select";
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

/** Option values that are not a point: the end select's "no end", either select's "the playhead", and a time from a link. */
const NO_END = -1;
const PLAYHEAD = -2;
const HERE = -3;
/** How far from the playhead R looks for a point to start at. Further away, it starts at the playhead itself. */
const SNAP_MS = 1500;
/** An option's height. A long list draws only the rows near where it is scrolled to, so it opens at once. */
const ROW_PX = 32;
/** The list's height, as its class below sets it (18rem). */
const LIST_PX = 288;
/** Lists up to this long draw every row; a longer one draws what is in view, and this many rows either side. */
const ALL_ROWS = 100;
const OVERSCAN = 10;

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
 * The times a range can snap to, in order: the events the timeline shows (API and failed requests, console errors and
 * warnings, clicks, input, pages) and the start and end of each voice segment. Two events at the same time are two
 * points: each is what someone may be looking for.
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
  return all.sort((a, b) => a.ms - b.ms);
}

/** The first point at or after `ms` (`after`: strictly after), in points sorted by time. */
function search(points: RangePoint[], ms: number, after = false): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (after ? points[mid]!.ms <= ms : points[mid]!.ms < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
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

/** Where R starts a selection: the point nearest the playhead within SNAP_MS (snapped), else the playhead itself. */
export function startAt(points: RangePoint[], ms: number, durationMs: number): { ms: number; snapped: boolean } {
  const i = search(points, ms);
  const near = [points[i - 1], points[i]].filter((p) => p !== undefined && Math.abs(p.ms - ms) <= SNAP_MS);
  const best = near.sort((a, b) => Math.abs(a.ms - ms) - Math.abs(b.ms - ms))[0];
  return best ? { ms: best.ms, snapped: true } : { ms: playheadMs(ms, "start", durationMs), snapped: false };
}

/** Two times as a range in order; the same time twice is one moment. */
export function spanOf(a: number, b?: number): TimeRange {
  if (b === undefined || a === b) return { fromMs: a };
  return a < b ? { fromMs: a, toMs: b } : { fromMs: b, toMs: a };
}

/**
 * A range kept inside the recording, from 0 to `limitMs` (its end, or a later event the End list offers): a link can
 * name any time. Null when nothing of it is left. A `limitMs` of 0 (not known yet) keeps it as it is.
 */
export function clampRange(range: TimeRange | null, limitMs: number): TimeRange | null {
  if (!range || limitMs <= 0) return range;
  const clamp = (ms: number) => Math.min(Math.max(ms, 0), limitMs);
  const fromMs = clamp(range.fromMs);
  if (range.toMs === undefined) return fromMs === range.fromMs ? range : { fromMs };
  const toMs = clamp(range.toMs);
  if (toMs <= fromMs) return null;
  return fromMs === range.fromMs && toMs === range.toMs ? range : { fromMs, toMs };
}

/** Whether a row (an event at `ms`, or a voice line from `ms` to `end`) falls inside the selection. */
export function isInRange(range: TimeRange | null, ms: number, end = ms): boolean {
  if (!range) return false;
  if (range.toMs === undefined) return Math.floor(ms) <= range.fromMs && range.fromMs <= Math.ceil(end);
  return ms <= range.toMs && end >= range.fromMs;
}

/** One choice in a list: a point (by its index in the list's points), or one of the values above. */
type Option = { value: number; label: string; point?: RangePoint };

const optionLabel = (p: RangePoint, side: Side) => `${preciseClock(shown(p.ms, side))} ${p.kind}`;

/**
 * The point an end stands on: the one picked, else the first whose time it is, exactly or as the ref rounds it (a link
 * holds 9799 for an event at 9799.25). -1 when none is.
 */
function pointAt(points: RangePoint[], ms: number, side: Side, picked?: number): number {
  if (picked !== undefined && points[picked]?.ms === ms) return picked;
  for (let i = search(points, ms - 1); i < points.length && points[i]!.ms <= ms + 1; i++) {
    const p = points[i]!;
    if (p.ms === ms || shown(p.ms, side) === ms) return i;
  }
  return -1;
}

/**
 * The options for one end: the points from `lo` to `hi`, and the end's current time where it is no point (from a link,
 * or the playhead), or the select would show nothing.
 */
function optionsFor(points: RangePoint[], lo: number, hi: number, side: Side, current: number | undefined, at: number): Option[] {
  const options: Option[] = [];
  for (let i = lo; i < hi; i++) options.push({ value: i, label: optionLabel(points[i]!, side), point: points[i] });
  if (current !== undefined && at < 0) {
    const here = { ms: current, kind: "time", text: "" };
    options.splice(Math.max(0, search(points, current) - lo), 0, { value: HERE, label: optionLabel(here, side), point: here });
  }
  return options;
}

function PointItem({ option, index }: { option: Option; index: number }) {
  const p = option.point;
  return (
    <SelectItem value={option.value} label={option.label} index={index} className="h-8">
      {p ? (
        <>
          <span className="type-tag tabular-nums">{option.label.slice(0, option.label.indexOf(" "))}</span>
          <span className={cn("w-12 shrink-0 type-tag", p.bad ? "text-destructive" : "text-muted-foreground")}>{p.kind}</span>
          <span className={cn("min-w-0 truncate", p.kind === "voice" && "italic")}>{p.text}</span>
        </>
      ) : (
        <span className="text-muted-foreground">{option.value === NO_END ? "No end: copy one moment" : "At the playhead"}</span>
      )}
    </SelectItem>
  );
}

/** The space of rows a long list does not draw, so it scrolls as if they were there. */
function Gap({ rows }: { rows: number }) {
  return <div aria-hidden="true" className="h-(--h)" style={{ "--h": `${rows * ROW_PX}px` } as CSSProperties} />;
}

/** Where to scroll so row `index` is in view, moving as little as possible. The list's padding (p-1) comes first. */
function scrollFor(index: number, scrollTop: number, height: number): number {
  const top = index * ROW_PX + 4;
  if (top < scrollTop) return top;
  if (top + ROW_PX > scrollTop + height) return top + ROW_PX + 4 - height;
  return scrollTop;
}

/**
 * One end's select. A long list draws only the rows near where it is scrolled to: a recording with thousands of events
 * would otherwise build thousands of options on every open, and keep them in the page after. Focus stays on the trigger
 * while the list is open (as on a native select), so a row scrolled out of the drawn ones never takes focus with it.
 */
function PointSelect({ label, options, value, onPick }: { label: string; options: Option[]; value: number; onPick: (v: number) => void }) {
  const items = useMemo(() => options.map(({ value, label }) => ({ value, label })), [options]);
  const content = useRef<HTMLDivElement | null>(null);
  // The selected row in the middle of the list.
  const selectedTop = () => Math.max(0, options.findIndex((o) => o.value === value) * ROW_PX - (LIST_PX - ROW_PX) / 2);
  const [scrollTop, setScrollTop] = useState(selectedTop);
  const windowed = options.length > ALL_ROWS;
  const first = windowed ? Math.max(0, Math.floor(scrollTop / ROW_PX) - OVERSCAN) : 0;
  const last = windowed ? Math.min(options.length, Math.ceil((scrollTop + LIST_PX) / ROW_PX) + OVERSCAN) : options.length;
  const scrollTo = (top: number) => {
    setScrollTop(top);
    if (content.current) content.current.scrollTop = top;
  };
  return (
    <Select<number>
      items={items}
      value={value}
      virtualFocus
      onValueChange={(v) => v !== null && onPick(v)}
      // Draw the rows around the selected one as the list opens: the list opens with that row over the trigger.
      onOpenChange={(open) => open && setScrollTop(selectedTop())}
      onHighlight={(_, { index }) => {
        const el = content.current;
        if (el && index >= 0) scrollTo(scrollFor(index, el.scrollTop, el.clientHeight));
      }}
    >
      <SelectFieldLabel>{label}</SelectFieldLabel>
      <SelectTrigger size="sm" className="max-w-44" onMouseDown={noFocusOnPress}>
        <SelectValue />
      </SelectTrigger>
      {/* The content is the scroller (its --available-height stays on it), and the rows follow its scroll position. */}
      <SelectContent
        ref={content}
        className="max-h-[min(18rem,var(--available-height))] w-[min(30rem,var(--available-width))]"
        onScroll={(e: UIEvent<HTMLDivElement>) => setScrollTop(e.currentTarget.scrollTop)}
      >
        <SelectList>
          {first > 0 && <Gap rows={first} />}
          {options.slice(first, last).map((o, k) => (
            <PointItem key={o.value} option={o} index={first + k} />
          ))}
          {last < options.length && <Gap rows={options.length - last} />}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

const PLAYHEAD_OPTION: Option = { value: PLAYHEAD, label: "Playhead" };
const NO_END_OPTION: Option = { value: NO_END, label: "No end" };

/**
 * The range's two ends, its length and its ref. Memoised, with its options: the recording around it renders on every
 * playhead tick, and a long recording's lists hold thousands of points.
 */
export const RangeBar = memo(function RangeBar({
  range,
  points: eventPoints,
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
  // The recording's own start and end are always there, so a recording with no events and no voice still has a range.
  const points = useMemo(() => {
    const all: RangePoint[] = [{ ms: 0, kind: "start", text: "Recording starts" }, ...eventPoints];
    if (durationMs > 0) all.splice(search(all, durationMs, true), 0, { ms: durationMs, kind: "end", text: "Recording ends" });
    return all;
  }, [eventPoints, durationMs]);
  // Which of two points at the same time each end was picked from, so the select shows that one.
  const [picked, setPicked] = useState<{ start?: number; end?: number }>({});
  // A start comes before the end, and an end after the start: each list holds the points on its side of the other end.
  const startsEnd = toMs === undefined ? points.length : search(points, toMs);
  const endsStart = search(points, fromMs, true);
  // An end's point, when it is in that end's list. A link's 9799 to 9799.25 starts on no point: 9799.25 is the end.
  const inList = (at: number, lo: number, hi: number) => (at >= lo && at < hi ? at : -1);
  const fromAt = inList(pointAt(points, fromMs, "start", picked.start), 0, startsEnd);
  const toAt = toMs === undefined ? -1 : inList(pointAt(points, toMs, "end", picked.end), endsStart, points.length);
  const starts = useMemo(
    () => [PLAYHEAD_OPTION, ...optionsFor(points, 0, startsEnd, "start", fromMs, fromAt)],
    [points, startsEnd, fromMs, fromAt],
  );
  const ends = useMemo(
    () => [NO_END_OPTION, PLAYHEAD_OPTION, ...optionsFor(points, endsStart, points.length, "end", toMs, toAt)],
    [points, endsStart, toMs, toAt],
  );
  const isRange = toMs !== undefined;
  function pickStart(v: number) {
    if (v === HERE) return;
    if (v === PLAYHEAD) return onChange(playheadSpan(readNow(), toMs, "end", durationMs));
    const ms = points[v]!.ms;
    setPicked((p) => ({ ...p, start: v }));
    onChange({ fromMs: ms, toMs }, ms);
  }
  function pickEnd(v: number) {
    if (v === HERE) return;
    if (v === NO_END) return onChange({ fromMs });
    if (v === PLAYHEAD) return onChange(playheadSpan(readNow(), fromMs, "start", durationMs));
    const ms = points[v]!.ms;
    setPicked((p) => ({ ...p, end: v }));
    onChange({ fromMs, toMs: ms }, ms);
  }
  return (
    <div
      role="group"
      aria-label="Time range"
      data-slot="range"
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-t py-2"
    >
      <PointSelect label="Start" options={starts} value={fromAt < 0 ? HERE : fromAt} onPick={pickStart} />
      <PointSelect label="End" options={ends} value={!isRange ? NO_END : toAt < 0 ? HERE : toAt} onPick={pickEnd} />
      <span className="type-code whitespace-nowrap text-muted-foreground" data-slot="range-length">
        {isRange ? spanLength(shown(toMs, "end") - shown(fromMs, "start")) : "one moment"}
      </span>
      {/* The ref asks for room for its whole text (a long one still fits 36ch), so where the controls leave less,
          beside the side panel, it wraps to a line of its own with Copy and Clear instead of shrinking to "ta…".
          On a narrow screen it takes the last line alone. Either way it shows before it is copied. */}
      <span
        className="min-w-0 grow basis-[36ch] truncate type-code text-muted-foreground max-md:order-last max-md:basis-full"
        data-slot="range-ref"
        title={rangeRef}
      >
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
});
