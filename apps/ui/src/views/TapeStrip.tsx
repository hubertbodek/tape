// The compact tape: the whole recording on one ruler, and the viewer's only scrubber besides the expanded dock.
// "tracks" has one row per source (voice, clicks, network, console); "bar" is one line with clicks, failures and
// warnings over a progress fill. The playhead is lamp red and carries the time. Clicking or dragging seeks;
// hovering shows the time and the nearest event; the arrow keys step five seconds, Home and End jump to the ends.
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { cn } from "@/lib/utils";
import type { IndexedEvent, TranscriptSegment } from "../api.ts";
import { clock } from "../format.ts";
import type { TimeRange } from "./RangeBar.tsx";
import { usePlayhead } from "./usePlayhead.ts";

const TRACKS = ["voice", "clicks", "network", "console"] as const;
type Track = (typeof TRACKS)[number];
export type Tone = "fg" | "hollow" | "muted" | "bad" | "warn";
/** One event on the tape. `kind` and `text` feed the hover tip. */
export type Mark = { ms: number; endMs?: number; tone: Tone; kind: string; text: string };

const STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
/** Room one ruler label needs ("1:30:00" in type-tag plus its padding), so labels never run into each other. */
const LABEL_PX = 64;
const pct = (ms: number, total: number) => `${Math.min(100, Math.max(0, (ms / total) * 100))}%`;
/** A span's width, cut at the end of the recording: a voice segment can end after the video does. */
const span = (ms: number, endMs: number, total: number) =>
  `max(2px, ${(Math.max(0, Math.min(endMs, total) - Math.min(ms, total)) / total) * 100}%)`;

export const isApi = (e: IndexedEvent) =>
  e.kind === "network" && ["fetch", "xhr", "document", "websocket", "eventsource"].includes(e.resourceType);
export const isFailed = (e: IndexedEvent) => e.kind === "network" && (!!e.error || e.status === 0 || (e.status ?? 0) >= 400);

export function marksFor(events: IndexedEvent[], transcript: TranscriptSegment[]): Record<Track, Mark[]> {
  const out: Record<Track, Mark[]> = { voice: [], clicks: [], network: [], console: [] };
  for (const s of transcript) out.voice.push({ ms: s.startMs, endMs: s.endMs, tone: "fg", kind: "voice", text: `“${s.text}”` });
  for (const e of events) {
    if (e.kind === "click")
      out.clicks.push({ ms: e.ms, tone: "fg", kind: "click", text: e.text ? `“${e.text}” ${e.selector}` : e.selector });
    else if (e.kind === "input") out.clicks.push({ ms: e.ms, tone: "hollow", kind: "input", text: `${e.value} → ${e.selector}` });
    else if (e.kind === "tab" && !e.initial) out.clicks.push({ ms: e.ms, tone: "muted", kind: "tab", text: e.title || e.url });
    else if (e.kind === "network") {
      const bad = isFailed(e);
      if (bad || isApi(e))
        out.network.push({
          ms: e.ms,
          tone: bad ? "bad" : "muted",
          kind: e.resourceType,
          text: `${e.error ?? e.status ?? "…"} ${e.method} ${e.url}`,
        });
    } else if (e.kind === "console") {
      const tone = e.level === "error" ? "bad" : e.level === "warn" ? "warn" : "muted";
      out.console.push({ ms: e.ms, tone, kind: e.level, text: e.message.slice(0, 200) });
    }
  }
  // Failures last, so a red tick is never hidden under a grey one at the same spot.
  for (const t of TRACKS) out[t].sort((a, b) => Number(a.tone === "bad") - Number(b.tone === "bad"));
  return out;
}

const TONE_TEXT: Record<Tone, string> = {
  fg: "text-foreground",
  hollow: "text-muted-foreground",
  muted: "text-muted-foreground",
  bad: "text-destructive",
  warn: "text-warning",
};

function TrackMark({ m, total }: { m: Mark; total: number }) {
  const at = { "--left": pct(m.ms, total) } as CSSProperties;
  if (m.endMs != null)
    return (
      <span
        className="absolute top-2 left-(--left) h-2.5 w-(--w) bg-foreground/80"
        style={{ "--left": pct(m.ms, total), "--w": span(m.ms, m.endMs, total) } as CSSProperties}
      />
    );
  switch (m.tone) {
    case "fg":
      return <span className="absolute top-[9px] left-(--left) -ml-1 size-2 rounded-full bg-foreground" style={at} />;
    case "hollow":
      return <span className="absolute top-[9px] left-(--left) -ml-1 size-2 rounded-full border-mark border-muted-foreground" style={at} />;
    case "bad":
      return <span className="absolute top-[5px] left-(--left) -ml-px h-4 w-1 bg-destructive" style={at} />;
    case "warn":
      return <span className="absolute top-[7px] left-(--left) -ml-px h-3 w-1 bg-warning" style={at} />;
    default:
      return <span className="absolute top-[7px] left-(--left) h-3 w-0.5 bg-muted-foreground/70" style={at} />;
  }
}

const Tracks = memo(function Tracks({ marks, total }: { marks: Record<Track, Mark[]>; total: number }) {
  return (
    <>
      {TRACKS.map((t) => (
        <div key={t} className="relative h-[26px] border-t border-border/70">
          {marks[t].map((m, i) => (
            <TrackMark key={i} m={m} total={total} />
          ))}
        </div>
      ))}
    </>
  );
});

/** The bar keeps what matters at a glance: clicks, failures and warnings, with the voice as a thin line under them. */
const BarMarks = memo(function BarMarks({ marks, total }: { marks: Record<Track, Mark[]>; total: number }) {
  return (
    <>
      {marks.voice.map((m, i) => (
        <span
          key={`v${i}`}
          className="absolute bottom-0 left-(--left) h-[3px] w-(--w) bg-foreground/60"
          style={{ "--left": pct(m.ms, total), "--w": span(m.ms, m.endMs ?? m.ms, total) } as CSSProperties}
        />
      ))}
      {[...marks.clicks, ...marks.network, ...marks.console]
        .filter((m) => m.tone === "fg" || m.tone === "bad" || m.tone === "warn")
        .map((m, i) => (
          <span
            key={i}
            className={cn(
              "absolute inset-y-0 left-(--left) -ml-px",
              m.tone === "fg" ? "w-0.5 bg-foreground" : m.tone === "bad" ? "w-[3px] bg-destructive" : "w-[3px] bg-warning",
            )}
            style={{ "--left": pct(m.ms, total) } as CSSProperties}
          />
        ))}
    </>
  );
});

/** The event nearest to `ms` within `tolerance`, failures first; voice is the fallback while someone speaks. */
function nearest(marks: Record<Track, Mark[]>, ms: number, tolerance: number): Mark | null {
  let best: Mark | null = null;
  let gap = tolerance;
  for (const t of ["clicks", "network", "console"] as const)
    for (const m of marks[t]) {
      const d = Math.abs(m.ms - ms);
      if (d < gap || (d <= tolerance && best && m.tone === "bad" && best.tone !== "bad")) {
        gap = d;
        best = m;
      }
    }
  return best ?? marks.voice.find((m) => ms >= m.ms && ms <= (m.endMs ?? m.ms)) ?? null;
}

/** The selection drawn over a tape: a shaded span between two edges, or one line for a moment. Positions are CSS lengths. */
export function RangeBand({ left, width }: { left: string; width?: string }) {
  return (
    <div
      data-slot="range-band"
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-y-0 left-(--left) z-[1]",
        width === undefined ? "-ml-px w-0.5 bg-foreground/70" : "w-(--w) border-x border-foreground/70 bg-foreground/10",
      )}
      style={{ "--left": left, "--w": width } as CSSProperties}
    />
  );
}

export function TapeStrip({
  variant,
  durationMs,
  events,
  transcript,
  nowMs,
  playing,
  readNow,
  range,
  onSeek,
}: {
  variant: "tracks" | "bar";
  durationMs: number;
  events: IndexedEvent[];
  transcript: TranscriptSegment[];
  nowMs: number;
  playing: boolean;
  /** The video's current time, read every frame while it plays. */
  readNow: () => number;
  /** The selected span, drawn over the tracks. Dragging still scrubs: the range is picked in the range bar. */
  range?: TimeRange | null;
  onSeek: (ms: number) => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const total = Math.max(1000, durationMs);
  // The playhead and the fill move by transforms written on them, not by a custom property on the strip: that would
  // restyle every mark in the tracks each frame while the video plays.
  usePlayhead(
    (ms) => {
      const p = Math.min(1, Math.max(0, ms / total));
      if (fill.current) fill.current.style.transform = `scaleX(${p})`;
      // Percent of its own width: the playhead's track is the strip less the playhead.
      if (head.current) head.current.style.transform = `translateX(${p * 100}%)`;
    },
    nowMs,
    playing,
    readNow,
  );
  const marks = useMemo(() => marksFor(events, transcript), [events, transcript]);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<{ x: number; top: number; clientX: number; ms: number } | null>(null);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const maxLabels = width ? Math.max(2, Math.min(8, Math.floor(width / LABEL_PX))) : 8;
  const step = (STEPS_S.find((s) => total / 1000 / s <= maxLabels) ?? 14_400) * 1000;
  const ticks = useMemo(() => {
    const out: number[] = [];
    for (let t = step; t < total; t += step) out.push(t);
    return out;
  }, [total, step]);

  const msAt = (clientX: number) => {
    const r = area.current?.getBoundingClientRect();
    if (!r || r.width === 0) return null;
    return Math.round(Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * total);
  };
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const ms = msAt(e.clientX);
    if (ms != null) onSeek(ms);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const ms = msAt(e.clientX);
    if (ms == null) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) onSeek(ms);
    const r = e.currentTarget.getBoundingClientRect();
    setHover({ x: e.clientX - r.left, top: r.top, clientX: e.clientX, ms });
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const to =
      e.key === "ArrowLeft" ? nowMs - 5000 : e.key === "ArrowRight" ? nowMs + 5000 : e.key === "Home" ? 0 : e.key === "End" ? total : null;
    if (to == null || e.shiftKey) return;
    e.preventDefault();
    onSeek(Math.min(total, Math.max(0, to)));
  }

  const near = hover && nearest(marks, hover.ms, (total / Math.max(1, width)) * 5);
  const bar = variant === "bar";
  const flip = nowMs / total > 0.94;
  return (
    <div
      className={cn(
        "v-tape grid select-none",
        bar ? "grid-cols-1" : "grid-cols-[76px_minmax(0,1fr)] overflow-hidden rounded-lg border bg-card",
      )}
      data-variant={variant}
    >
      {!bar && (
        <div className="flex flex-col border-r" aria-hidden="true">
          <div className="h-6" />
          {TRACKS.map((t) => (
            <div key={t} className="flex h-[26px] items-center border-t border-border/70 px-2.5 type-tag text-muted-foreground">
              {t}
            </div>
          ))}
        </div>
      )}
      {/* oxlint-disable-next-line tape-ui/prefer-components -- the strip draws event tracks; a Slider rebuild is a separate task */}
      <div
        ref={area}
        role="slider"
        tabIndex={0}
        aria-label="Tape position"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={Math.round(nowMs)}
        aria-valuetext={clock(nowMs)}
        onPointerDown={down}
        onPointerMove={move}
        onPointerLeave={() => setHover(null)}
        onKeyDown={key}
        className={cn(
          "relative cursor-pointer touch-none outline-none focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset",
          bar ? "h-4 overflow-x-clip bg-foreground/15" : "overflow-hidden",
        )}
      >
        {bar ? (
          <>
            <div ref={fill} className="pointer-events-none absolute inset-0 origin-left bg-foreground/25 [transform:scaleX(0)]" />
            <BarMarks marks={marks} total={total} />
          </>
        ) : (
          <>
            <div className="relative h-6">
              {ticks.map((t) => (
                <span
                  key={t}
                  className="absolute inset-y-0 left-(--left) border-l border-border pl-1.5 type-tag leading-6 text-muted-foreground"
                  style={{ "--left": pct(t, total) } as CSSProperties}
                >
                  {(1 - t / total) * (width || 1000) >= LABEL_PX ? clock(t) : ""}
                </span>
              ))}
            </div>
            <Tracks marks={marks} total={total} />
          </>
        )}
        {range && (
          <RangeBand left={pct(range.fromMs, total)} width={range.toMs === undefined ? undefined : span(range.fromMs, range.toMs, total)} />
        )}
        {hover && (
          <div
            className="pointer-events-none absolute inset-y-0 left-(--left) w-px bg-foreground/45"
            style={{ "--left": `${hover.x}px` } as CSSProperties}
          />
        )}
        {/* A track as wide as the strip less the playhead, slid along it, so the playhead stays inside at both ends. */}
        <div
          ref={head}
          className={cn(
            "pointer-events-none absolute left-0 z-[2]",
            bar ? "-inset-y-[5px] w-[calc(100%-2px)]" : "inset-y-0 w-[calc(100%-1px)]",
          )}
        >
          <div className={cn("absolute inset-y-0 left-0 bg-record", bar ? "w-0.5" : "w-px")}>
            {!bar && (
              <span
                className={cn(
                  "absolute top-1 bg-record px-1.5 type-tag whitespace-nowrap text-record-foreground",
                  flip ? "right-0" : "left-0",
                )}
                data-slot="playhead-time"
              >
                {clock(nowMs)}
              </span>
            )}
          </div>
        </div>
      </div>
      {hover && (
        // oxlint-disable-next-line tape-ui/prefer-components -- follows the pointer over the strip; moves to Tooltip with the Slider rebuild
        <div
          role="tooltip"
          className="pointer-events-none fixed top-(--top) left-(--left) z-40 flex max-w-[420px] -translate-x-1/2 -translate-y-full items-baseline gap-2.5 overflow-hidden rounded-md border bg-popover px-2 py-1.5 whitespace-nowrap text-popover-foreground"
          style={
            {
              "--left": `${Math.min(window.innerWidth - 120, Math.max(120, hover.clientX))}px`,
              "--top": `${hover.top - 8}px`,
            } as CSSProperties
          }
        >
          <span className="type-tag">{clock(hover.ms)}</span>
          {near && near.kind !== "voice" && <span className={cn("type-tag", TONE_TEXT[near.tone])}>{near.kind}</span>}
          {near && <span className={cn("truncate type-body-sm", near.kind === "voice" && "italic")}>{near.text}</span>}
        </div>
      )}
    </div>
  );
}
