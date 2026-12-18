// The expanded tape: a full-width dock at the bottom with labelled events in lanes, zoom (1× fits the whole
// recording) and a minimap with the visible window. Clicking or dragging the canvas seeks; the wheel scrolls
// sideways, ⌘/⌃ + wheel zooms. With Follow on, the view scrolls with the playhead once it passes the middle;
// scrolling by hand while it plays turns Follow off.
// Only the events inside the visible window are drawn, so a long recording with 100k events stays cheap.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { ArrowRightToLineIcon, ChevronDownIcon, MinusIcon, PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import { Toggle } from "@/components/ui/toggle";
import { cn } from "@/lib/utils";
import type { IndexedEvent, TranscriptSegment } from "../api.ts";
import { clock } from "../format.ts";
import { StatLine, Tip, ZOOM_MAX, type Stats } from "./Player.tsx";
import type { TimeRange } from "./RangeBar.tsx";
import { isApi, isFailed, RangeBand } from "./TapeStrip.tsx";
import { usePlayhead } from "./usePlayhead.ts";

const LANES = [
  { id: "voice", h: 40, n: 1 },
  { id: "clicks", h: 34, n: 1 },
  { id: "network", h: 78, n: 3 },
  { id: "console", h: 56, n: 2 },
] as const;
type LaneId = (typeof LANES)[number]["id"];
/** Width of one character of the 11px mono labels, for packing without measuring. */
const CHAR_PX = 6.7;
/** Lanes cull to the view in steps this wide, so a view that scrolls every frame re-renders them only per step. */
const CULL_PX = 256;
const MAJOR_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const MINOR_DIV: Record<number, number> = {
  1: 2,
  2: 2,
  5: 5,
  10: 2,
  15: 3,
  30: 3,
  60: 2,
  120: 2,
  300: 5,
  600: 2,
  900: 3,
  1800: 3,
  3600: 2,
};

type Tone = "fg" | "muted" | "bad" | "warn";
type Item = {
  key: number;
  ms: number;
  /** The mark's width in px: a network request's duration, a fixed dot or tick otherwise. */
  w: number;
  mark: "dot" | "hollow" | "tick" | "bar";
  tone: Tone;
  label: string;
  /** Set by packing: the row inside the lane, and a cap on the label so it stops before the next item. */
  row: number;
  max?: number;
};

const path = (url: string) => {
  try {
    const u = new URL(url);
    return u.pathname + u.search || "/";
  } catch {
    return url;
  }
};
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function itemsFor(events: IndexedEvent[]): Record<Exclude<LaneId, "voice">, Omit<Item, "w" | "row">[]> {
  const out: Record<Exclude<LaneId, "voice">, Omit<Item, "w" | "row">[]> = { clicks: [], network: [], console: [] };
  for (const e of events) {
    const key = e.index;
    if (e.kind === "click") out.clicks.push({ key, ms: e.ms, mark: "dot", tone: "fg", label: short(e.text || e.selector, 60) });
    else if (e.kind === "input") out.clicks.push({ key, ms: e.ms, mark: "hollow", tone: "muted", label: short(e.selector, 60) });
    else if (e.kind === "navigation") out.clicks.push({ key, ms: e.ms, mark: "tick", tone: "muted", label: `→ ${short(e.url, 60)}` });
    else if (e.kind === "tab" && !e.initial)
      out.clicks.push({ key, ms: e.ms, mark: "tick", tone: "muted", label: `tab ${short(e.title || e.url, 60)}` });
    else if (e.kind === "network" && (isApi(e) || isFailed(e)))
      out.network.push({
        key,
        ms: e.ms,
        mark: "bar",
        tone: isFailed(e) ? "bad" : "muted",
        label: `${e.error ? short(e.error, 30) : (e.status ?? "…")} ${e.method} ${short(path(e.url), 60)}`,
      });
    else if (e.kind === "console")
      out.console.push({
        key,
        ms: e.ms,
        mark: "bar",
        tone: e.level === "error" ? "bad" : e.level === "warn" ? "warn" : "muted",
        label: short(e.message.replace(/\s+/g, " "), 44),
      });
  }
  return out;
}

/** Greedy rows: an item takes the first row free at its x; when none is, the neighbour's label is cut to make room. */
function pack(items: Item[], rows: number): Item[] {
  const end = Array<number>(rows).fill(-1e9);
  const prev = Array<Item | null>(rows).fill(null);
  for (const it of items) {
    const x = it.ms;
    let row = end.findIndex((e) => e + 12 <= x);
    if (row < 0) {
      row = end.indexOf(Math.min(...end));
      const p = prev[row];
      if (p) {
        p.max = x - p.ms - p.w - 16;
        if (p.max < 28) p.label = "";
      }
    }
    it.row = row;
    prev[row] = it;
    end[row] = x + it.w + it.label.length * CHAR_PX + 8;
  }
  return items;
}

const TONE_TEXT: Record<Tone, string> = {
  fg: "text-foreground",
  muted: "text-muted-foreground",
  bad: "text-destructive",
  warn: "text-warning",
};
const TONE_BAR: Record<Tone, string> = { fg: "bg-foreground", muted: "bg-muted-foreground/60", bad: "bg-destructive", warn: "bg-warning" };

function Mark({ it }: { it: Item }): ReactNode {
  switch (it.mark) {
    case "dot":
      return <i className="-ml-1 size-2 shrink-0 rounded-full bg-foreground" />;
    case "hollow":
      return <i className="-ml-1 size-2 shrink-0 rounded-full border-mark border-muted-foreground" />;
    case "tick":
      return <i className="-ml-px h-3.5 w-0.5 shrink-0 bg-muted-foreground" />;
    default:
      return <i className={cn("h-2.5 w-(--w) min-w-[3px] shrink-0", TONE_BAR[it.tone])} style={{ "--w": `${it.w}px` } as CSSProperties} />;
  }
}

const Lane = memo(function Lane({ items, h, from, to }: { items: Item[]; h: number; from: number; to: number }) {
  return (
    <div className="relative h-(--h) overflow-hidden border-t border-border/70" style={{ "--h": `${h}px` } as CSSProperties}>
      {items.map((it) =>
        it.ms + it.w + it.label.length * CHAR_PX < from || it.ms > to ? null : (
          <div
            key={it.key}
            data-event-index={it.key}
            className="absolute top-(--top) left-(--left) flex h-[18px] items-center gap-1.5 font-mono text-2xs leading-4.5 whitespace-nowrap"
            style={{ "--left": `${it.ms}px`, "--top": `${8 + it.row * 22}px` } as CSSProperties}
          >
            <Mark it={it} />
            {it.label && (
              <span
                className={cn("max-w-(--max) overflow-hidden text-ellipsis", TONE_TEXT[it.tone])}
                style={it.max != null ? ({ "--max": `${it.max}px` } as CSSProperties) : undefined}
              >
                {it.label}
              </span>
            )}
          </div>
        ),
      )}
    </div>
  );
});

export function TapeDock({
  durationMs,
  events,
  transcript,
  nowMs,
  playing,
  readNow,
  zoom,
  stats,
  onZoom,
  follow,
  onFollow,
  range: selected,
  onSeek,
  onCollapse,
}: {
  durationMs: number;
  events: IndexedEvent[];
  transcript: TranscriptSegment[];
  nowMs: number;
  playing: boolean;
  /** The video's current time, read every frame while it plays. */
  readNow: () => number;
  zoom: number;
  stats: Stats;
  onZoom: (z: number | ((z: number) => number)) => void;
  follow: boolean;
  onFollow: (follow: boolean) => void;
  /** The selected span, drawn over the lanes. */
  range?: TimeRange | null;
  onSeek: (ms: number) => void;
  onCollapse: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const mini = useRef<HTMLDivElement>(null);
  const canvasHead = useRef<HTMLDivElement>(null);
  const miniHead = useRef<HTMLDivElement>(null);
  const [viewW, setViewW] = useState(0);
  const [scrollX, setScrollX] = useState(0);
  const total = Math.max(1000, durationMs);
  const pps = viewW ? (viewW / (total / 1000)) * zoom : 0;
  const canvasW = Math.round((pps * total) / 1000);
  const X = (ms: number) => (ms / 1000) * pps;
  const following = useRef(false);
  following.current = follow && playing;
  /** True while a press on the canvas seeks: scrolling under the pointer then would push each seek further on. */
  const scrubbing = useRef(false);
  // The playheads move by transform, written on the playheads themselves: a custom property on the canvas would
  // restyle every mark under it each frame. Following, the view scrolls in the same frame: the playhead runs to the
  // middle, then the tape moves under it. The scroll goes before the style writes, so the frame needs no extra recalc.
  usePlayhead(
    (ms) => {
      const p = Math.min(1, Math.max(0, ms / total));
      const el = scroller.current;
      if (following.current && !scrubbing.current && el && canvasW - viewW >= 1) {
        const x = p * canvasW;
        const left = el.scrollLeft;
        if (x > left + viewW / 2) el.scrollLeft = Math.min(canvasW - viewW, x - viewW / 2);
        else if (x < left) el.scrollLeft = Math.max(0, x - viewW * 0.2);
      }
      if (canvasHead.current) canvasHead.current.style.transform = `translateX(${Math.round(p * canvasW)}px)`;
      // Percent of its own width: the minimap's playhead track is the minimap less the playhead.
      if (miniHead.current) miniHead.current.style.transform = `translateX(${p * 100}%)`;
    },
    nowMs,
    playing,
    readNow,
  );

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setViewW(entry!.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Zooming keeps the playhead a fifth of the way in, like opening the dock does.
  const now = useRef(nowMs);
  now.current = nowMs;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !pps) return;
    el.scrollLeft = Math.min(canvasW - viewW, Math.max(0, (now.current / 1000) * pps - viewW * 0.22));
    setScrollX(el.scrollLeft);
  }, [pps, canvasW, viewW]);

  // Following and paused, keep the playhead in view after a seek from anywhere else (keys, rows, the strip).
  useEffect(() => {
    const el = scroller.current;
    if (!el || !pps || !follow || playing) return;
    const x = (nowMs / 1000) * pps;
    if (x < el.scrollLeft || x > el.scrollLeft + viewW) el.scrollLeft = Math.min(canvasW - viewW, Math.max(0, x - viewW * 0.2));
  }, [nowMs, playing, follow, pps, viewW, canvasW]);

  /**
   * Scrolling by hand while the view follows a playing video would fight it, so it turns Follow off. The ref stops
   * the following at once, before the frames that run until React renders the change.
   */
  const unfollow = () => {
    if (!following.current || canvasW - viewW < 1) return; // at Fit there is nothing to scroll
    following.current = false;
    onFollow(false);
  };
  const unfollowRef = useRef(unfollow);
  unfollowRef.current = unfollow;

  // The wheel scrolls the tape sideways; with ⌘ or ⌃ held it zooms. Not passive, to keep the page from scrolling.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        e.preventDefault();
        onZoom((z) => z * (e.deltaY < 0 ? 1.15 : 0.87));
        return;
      }
      unfollowRef.current();
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [onZoom]);

  const base = useMemo(() => itemsFor(events), [events]);
  const lanes = useMemo(() => {
    if (!pps) return null;
    const px = (ms: number) => (ms / 1000) * pps;
    const place = (list: Omit<Item, "w" | "row">[], rows: number, width: (it: Omit<Item, "w" | "row">) => number) =>
      pack(
        list.map((it) => ({ ...it, ms: px(it.ms), w: width(it), row: 0 })),
        rows,
      );
    const durations = new Map(events.map((e) => [e.index, e.kind === "network" ? (e.durationMs ?? 0) : 0]));
    return {
      clicks: place(base.clicks, 1, () => 8),
      network: place(base.network, 3, (it) => Math.max(3, px(durations.get(it.key) ?? 0))),
      console: place(base.console, 2, () => 4),
    };
  }, [base, events, pps]);

  const ticks = useMemo(() => {
    if (!pps) return [];
    const major = MAJOR_S.find((s) => s * pps >= 72) ?? 7200;
    const minor = major / (MINOR_DIV[major] ?? 2);
    const out: { ms: number; major: boolean }[] = [];
    const from = Math.max(0, Math.floor(((scrollX - 100) / pps) * 1000));
    const to = ((scrollX + viewW + 100) / pps) * 1000;
    for (let t = Math.ceil(from / 1000 / minor) * minor; t * 1000 < Math.min(total, to); t += minor)
      out.push({ ms: t * 1000, major: Math.abs(t / major - Math.round(t / major)) < 1e-6 });
    return out;
  }, [pps, scrollX, viewW, total]);

  // The minimap, bucketed to one mark per pixel-ish column and tone.
  const miniMarks = useMemo(() => {
    const seen = new Set<string>();
    const out: { at: number; tone: Tone | "click" }[] = [];
    for (const e of events) {
      const tone: Tone | "click" | null =
        e.kind === "click"
          ? "click"
          : isFailed(e) || (e.kind === "console" && e.level === "error")
            ? "bad"
            : (e.kind === "network" && isApi(e)) || e.kind === "console" || e.kind === "input"
              ? "muted"
              : null;
      if (!tone) continue;
      // Events logged after the video's end still belong on the minimap, at its right edge.
      const at = Math.round(Math.min(1, Math.max(0, e.ms / total)) * 1000);
      const id = `${at}${tone}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ at: at / 10, tone });
    }
    return out;
  }, [events, total]);

  // Built once per recording: following scrolls, and so renders the dock, every frame.
  const miniContent = useMemo(
    () => (
      <>
        {transcript.map((s, i) => (
          <i
            key={i}
            className="absolute top-[9px] left-(--left) h-1 w-(--w) bg-foreground/35"
            style={{ "--left": `${(s.startMs / total) * 100}%`, "--w": `${((s.endMs - s.startMs) / total) * 100}%` } as CSSProperties}
          />
        ))}
        {miniMarks.map((m, i) => (
          <i
            key={i}
            className={cn(
              "absolute top-[5px] left-(--left) z-1 h-3 w-px", // above the window's outline, so edge markers stay visible
              m.tone === "click" ? "bg-foreground" : m.tone === "bad" ? "bg-destructive" : "bg-muted-foreground/60",
            )}
            style={{ "--left": `min(${m.at}%, 100% - 1px)` } as CSSProperties}
          />
        ))}
      </>
    ),
    [transcript, miniMarks, total],
  );

  function seekAt(clientX: number) {
    const r = canvas.current?.getBoundingClientRect();
    if (!r || !pps) return;
    onSeek(Math.round(Math.min(total, Math.max(0, ((clientX - r.left) / pps) * 1000))));
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    scrubbing.current = true;
    seekAt(e.clientX);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) seekAt(e.clientX);
  }
  function miniTo(clientX: number) {
    const r = mini.current?.getBoundingClientRect();
    const el = scroller.current;
    if (!r || !el || !r.width) return;
    el.scrollLeft = ((clientX - r.left) / r.width) * canvasW - viewW / 2;
  }

  const from = Math.floor(scrollX / CULL_PX) * CULL_PX - CULL_PX;
  const to = from + viewW + 3 * CULL_PX;
  const x = X(nowMs);
  const range =
    zoom <= 1.01
      ? `${clock(0)}–${clock(total)} · whole recording`
      : `${clock((scrollX / pps) * 1000)}–${clock(Math.min(total, ((scrollX + viewW) / pps) * 1000))} of ${clock(total)}`;
  return (
    <section className="v-dock flex min-w-0 flex-col border-t bg-card select-none" aria-label="Tape, expanded">
      <div className="flex h-10 items-center gap-2.5 border-b pr-3 pl-2.5">
        <span className="type-label">Tape</span>
        <span className="truncate type-tag text-muted-foreground" data-slot="dock-range">
          {pps ? range : ""}
        </span>
        <span className="flex-1" />
        <StatLine stats={stats} className="max-md:hidden" />
        <Separator orientation="vertical" className="mx-1.5 h-5 data-vertical:self-center max-md:hidden" />
        <Tip label="Zoom out" keys={["−"]}>
          <Button variant="ghost" size="icon" aria-label="Zoom out" onClick={() => onZoom((z) => z / 1.4)}>
            <MinusIcon />
          </Button>
        </Tip>
        <Slider
          aria-label="Zoom"
          className="shrink-0 max-sm:hidden data-horizontal:w-24"
          min={1}
          max={ZOOM_MAX}
          step={0.1}
          value={[zoom]}
          onValueChange={(v) => onZoom(Array.isArray(v) ? v[0]! : v)}
        />
        <Tip label="Zoom in" keys={["+"]}>
          <Button variant="ghost" size="icon" aria-label="Zoom in" onClick={() => onZoom((z) => z * 1.4)}>
            <PlusIcon />
          </Button>
        </Tip>
        <Tip label="Follow playhead">
          <Toggle size="icon" aria-label="Follow playhead" pressed={follow} onPressedChange={onFollow}>
            <ArrowRightToLineIcon />
          </Toggle>
        </Tip>
        <Tip label="Fit whole recording" keys={["0"]}>
          <Button variant="outline" onClick={() => onZoom(1)}>
            Fit
          </Button>
        </Tip>
        <Tip label="Collapse tape" keys={["E"]}>
          <Button variant="ghost" size="icon" aria-label="Collapse tape" onClick={onCollapse}>
            <ChevronDownIcon />
          </Button>
        </Tip>
      </div>
      <div className="grid grid-cols-[76px_minmax(0,1fr)]">
        <div className="border-r type-tag text-muted-foreground" aria-hidden="true">
          <div className="h-[46px]" />
          {LANES.map((l) => (
            <div key={l.id} className="h-(--h) border-t border-border/70 px-2.5 pt-2" style={{ "--h": `${l.h}px` } as CSSProperties}>
              {l.id}
            </div>
          ))}
        </div>
        <div className="min-w-0">
          <div
            ref={mini}
            className="relative h-[22px] cursor-pointer touch-none overflow-hidden border-b bg-background"
            aria-hidden="true"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              unfollow();
              miniTo(e.clientX);
            }}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              unfollow(); // playback may have started mid-drag
              miniTo(e.clientX);
            }}
          >
            {miniContent}
            {canvasW > 0 && (
              <div
                className="pointer-events-none absolute inset-y-0 left-(--left) w-(--w) border border-foreground bg-foreground/10"
                style={{ "--left": `${(scrollX / canvasW) * 100}%`, "--w": `${Math.min(100, (viewW / canvasW) * 100)}%` } as CSSProperties}
              />
            )}
            <div ref={miniHead} className="absolute inset-y-0 left-0 w-[calc(100%-1px)]">
              <div className="absolute inset-y-0 left-0 w-px bg-record" />
            </div>
          </div>
          <div
            ref={scroller}
            className="overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            onScroll={(e) => setScrollX(e.currentTarget.scrollLeft)}
          >
            <div
              ref={canvas}
              className="relative w-(--w) cursor-pointer touch-none"
              style={{ "--w": canvasW ? `${canvasW}px` : "100%" } as CSSProperties}
              onPointerDown={down}
              onPointerMove={move}
              onLostPointerCapture={() => (scrubbing.current = false)}
              data-slot="dock-canvas"
            >
              <div className="relative h-6 type-tag">
                {ticks.map((t) => (
                  <span
                    key={t.ms}
                    className={cn(
                      "absolute inset-y-0 left-(--left) border-l pl-1.5 leading-6 text-muted-foreground",
                      t.major ? "border-border" : "border-border/60",
                    )}
                    style={{ "--left": `${X(t.ms)}px` } as CSSProperties}
                  >
                    {t.major && t.ms > 0 ? clock(t.ms) : ""}
                  </span>
                ))}
              </div>
              <div
                className="relative h-(--h) overflow-hidden border-t border-border/70"
                style={{ "--h": `${LANES[0].h}px` } as CSSProperties}
              >
                {transcript.map((s) => {
                  const left = X(s.startMs);
                  const w = Math.max(3, X(s.endMs - s.startMs));
                  if (left + w < from || left > to) return null;
                  const on = nowMs >= s.startMs && nowMs <= s.endMs;
                  return (
                    <div
                      key={s.startMs}
                      title={s.text}
                      className={cn(
                        "absolute top-[7px] left-(--left) h-[26px] w-(--w) truncate border-l-2 border-foreground px-2 py-1 type-body-sm",
                        on ? "bg-foreground/25" : "bg-foreground/12",
                      )}
                      style={{ "--left": `${left}px`, "--w": `${w}px` } as CSSProperties}
                    >
                      {w > 46 ? `“${s.text}”` : ""}
                    </div>
                  );
                })}
              </div>
              {lanes && (
                <>
                  <Lane items={lanes.clicks} h={LANES[1].h} from={from} to={to} />
                  <Lane items={lanes.network} h={LANES[2].h} from={from} to={to} />
                  <Lane items={lanes.console} h={LANES[3].h} from={from} to={to} />
                </>
              )}
              {selected && (
                // Cut at the recording's end, as the compact tape does: a band past it would widen the scroll.
                <RangeBand
                  left={`${X(Math.min(selected.fromMs, total))}px`}
                  width={
                    selected.toMs === undefined
                      ? undefined
                      : `${Math.max(2, X(Math.min(selected.toMs, total) - Math.min(selected.fromMs, total)))}px`
                  }
                />
              )}
              <div
                ref={canvasHead}
                data-slot="dock-playhead"
                className="pointer-events-none absolute inset-y-0 left-0 z-[2] w-px bg-record"
              >
                <span
                  className={cn(
                    "absolute top-1 bg-record px-1.5 type-tag whitespace-nowrap text-record-foreground",
                    x > canvasW - 60 ? "right-0" : "left-0",
                  )}
                >
                  {clock(nowMs)}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
