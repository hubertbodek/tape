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

/** The end select's "no end" choice. */
const NO_END = -1;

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

/** The point nearest `ms`, where a new selection starts. */
export function nearestPoint(points: RangePoint[], ms: number): number {
  let best = Math.max(0, Math.round(ms));
  let gap = Infinity;
  for (const p of points) {
    const d = Math.abs(p.ms - ms);
    if (d < gap) [best, gap] = [p.ms, d];
  }
  return best;
}

/** Whether a row (an event at `ms`, or a voice line from `ms` to `end`) falls inside the selection. */
export function isInRange(range: TimeRange | null, ms: number, end = ms): boolean {
  if (!range) return false;
  if (range.toMs === undefined) return ms <= range.fromMs && range.fromMs <= end;
  return ms <= range.toMs && end >= range.fromMs;
}

/** A time from the link that is none of the recording's points still has to be an option, or the select shows nothing. */
function withTime(points: RangePoint[], ms: number | undefined): RangePoint[] {
  if (ms === undefined || points.some((p) => p.ms === ms)) return points;
  return [...points, { ms, kind: "time", text: "from the link" }].sort((a, b) => a.ms - b.ms);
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

export function RangeBar({
  range,
  points,
  rangeRef,
  onChange,
  onClear,
}: {
  range: TimeRange;
  points: RangePoint[];
  /** The ref the copy button writes; none until the recording's meta has loaded. */
  rangeRef?: string;
  onChange: (range: TimeRange, moved: "start" | "end") => void;
  onClear: () => void;
}) {
  const { fromMs, toMs } = range;
  const options = withTime(withTime(points, fromMs), toMs);
  const starts = options.filter((p) => toMs === undefined || p.ms < toMs);
  const ends = options.filter((p) => p.ms > fromMs);
  const startItems = starts.map((p) => ({ value: p.ms, label: optionLabel(p) }));
  const endItems = [{ value: NO_END, label: "No end" }, ...ends.map((p) => ({ value: p.ms, label: optionLabel(p) }))];
  const isRange = toMs !== undefined;
  return (
    <div
      role="group"
      aria-label="Time range"
      data-slot="range"
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-t py-2"
    >
      <Select<number> items={startItems} value={fromMs} onValueChange={(v) => v != null && onChange({ fromMs: v, toMs }, "start")}>
        <SelectFieldLabel>Start</SelectFieldLabel>
        <SelectTrigger size="sm" className="max-w-44" onMouseDown={noFocusOnPress}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="w-auto max-w-[min(30rem,var(--available-width))]">
          {starts.map((p) => (
            <PointItem key={p.ms} p={p} />
          ))}
        </SelectContent>
      </Select>
      <Select<number>
        items={endItems}
        value={toMs ?? NO_END}
        onValueChange={(v) => v != null && onChange({ fromMs, toMs: v === NO_END ? undefined : v }, "end")}
      >
        <SelectFieldLabel>End</SelectFieldLabel>
        <SelectTrigger size="sm" className="max-w-44" onMouseDown={noFocusOnPress}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="w-auto max-w-[min(30rem,var(--available-width))]">
          <SelectItem value={NO_END} label="No end">
            <span className="text-muted-foreground">No end: copy one moment</span>
          </SelectItem>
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
