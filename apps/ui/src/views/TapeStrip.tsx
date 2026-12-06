// The tape strip: the whole recording on one ruler, one track per source, with the playhead in lamp red.
// The current time sits in the corner above the track names. Clicking or dragging seeks the video; the arrow keys step five seconds.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { cn } from "@/lib/utils";
import type { IndexedEvent, TranscriptSegment } from "../api.ts";
import { clock } from "../format.ts";

const TRACKS = ["voice", "clicks", "network", "console"] as const;
type Track = (typeof TRACKS)[number];
type Mark = { ms: number; endMs?: number; tone: "fg" | "muted" | "bad" | "warn"; title: string };

const STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
/** Room one ruler label needs ("1:30:00" in type-tag plus its padding), so labels never run into each other. */
const LABEL_PX = 64;
const pct = (ms: number, total: number) => `${Math.min(100, Math.max(0, (ms / total) * 100))}%`;

function marksFor(events: IndexedEvent[], transcript: TranscriptSegment[]): Record<Track, Mark[]> {
  const out: Record<Track, Mark[]> = { voice: [], clicks: [], network: [], console: [] };
  for (const s of transcript) out.voice.push({ ms: s.startMs, endMs: s.endMs, tone: "fg", title: s.text });
  for (const e of events) {
    if (e.kind === "click") out.clicks.push({ ms: e.ms, tone: "fg", title: `click ${e.text || e.selector}` });
    else if (e.kind === "input") out.clicks.push({ ms: e.ms, tone: "muted", title: `input ${e.selector}` });
    else if (e.kind === "tab" && !e.initial) out.clicks.push({ ms: e.ms, tone: "muted", title: `tab ${e.title || e.url}` });
    else if (e.kind === "network") {
      const bad = !!e.error || e.status === 0 || (e.status ?? 0) >= 400;
      const api = ["fetch", "xhr", "document", "websocket"].includes(e.resourceType);
      if (bad || api)
        out.network.push({ ms: e.ms, tone: bad ? "bad" : "muted", title: `${e.error ?? e.status ?? "…"} ${e.method} ${e.url}` });
    } else if (e.kind === "console") {
      const tone = e.level === "error" ? "bad" : e.level === "warn" ? "warn" : "muted";
      out.console.push({ ms: e.ms, tone, title: `${e.level} ${e.message.slice(0, 120)}` });
    }
  }
  // Failures last, so a red tick is never hidden under a grey one at the same spot.
  for (const t of TRACKS) out[t].sort((a, b) => Number(a.tone === "bad") - Number(b.tone === "bad"));
  return out;
}

const TONE = {
  fg: "bg-foreground",
  muted: "bg-muted-foreground/55",
  bad: "bg-destructive",
  warn: "bg-warning",
} as const;

const Tracks = memo(function Tracks({ marks, total }: { marks: Record<Track, Mark[]>; total: number }) {
  return (
    <>
      {TRACKS.map((t) => (
        <div key={t} className="relative h-5 border-t border-border/70">
          {marks[t].map((m, i) =>
            m.endMs != null ? (
              <span
                key={i}
                title={m.title}
                className="absolute top-1.5 h-2 min-w-0.5 bg-foreground/35"
                style={{ left: pct(m.ms, total), width: `max(2px, ${((m.endMs - m.ms) / total) * 100}%)` }}
              />
            ) : (
              <span key={i} title={m.title} className={cn("absolute top-1 h-3 w-0.5", TONE[m.tone])} style={{ left: pct(m.ms, total) }} />
            ),
          )}
        </div>
      ))}
    </>
  );
});

export function TapeStrip({
  durationMs,
  events,
  transcript,
  nowMs,
  onSeek,
  media,
}: {
  durationMs: number;
  events: IndexedEvent[];
  transcript: TranscriptSegment[];
  nowMs: number;
  onSeek: (ms: number) => void;
  /** The video the strip follows. While it plays, the playhead tracks currentTime every frame. */
  media?: RefObject<HTMLVideoElement | null>;
}) {
  const area = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const total = Math.max(1000, durationMs);
  const marks = useMemo(() => marksFor(events, transcript), [events, transcript]);
  const [width, setWidth] = useState(0);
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
    for (let t = 0; t < total; t += step) out.push(t);
    return out;
  }, [total, step]);

  // The playhead is placed imperatively. timeupdate (which drives nowMs) fires about four times a second, so a
  // React-placed playhead steps along in 250ms jumps; during playback a frame loop reads currentTime instead.
  const place = (ms: number) => {
    if (head.current) head.current.style.transform = `translateX(${pct(ms, total)})`;
  };
  useLayoutEffect(() => {
    if (!media?.current || media.current.paused) place(nowMs);
  });
  useEffect(() => {
    const video = media?.current;
    if (!video) return;
    let frame = 0;
    const follow = () => {
      place(video.currentTime * 1000);
      frame = requestAnimationFrame(follow);
    };
    const start = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(follow);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      place(video.currentTime * 1000);
    };
    video.addEventListener("play", start);
    video.addEventListener("pause", stop);
    video.addEventListener("ended", stop);
    if (!video.paused) start();
    return () => {
      cancelAnimationFrame(frame);
      video.removeEventListener("play", start);
      video.removeEventListener("pause", stop);
      video.removeEventListener("ended", stop);
    };
    // place reads `total` from this render; re-run when it changes so the loop uses the new scale.
  }, [media, total]);

  function seekAt(clientX: number) {
    const r = area.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    onSeek(Math.round(Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * total));
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekAt(e.clientX);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) seekAt(e.clientX);
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const to =
      e.key === "ArrowLeft" ? nowMs - 5000 : e.key === "ArrowRight" ? nowMs + 5000 : e.key === "Home" ? 0 : e.key === "End" ? total : null;
    if (to == null) return;
    e.preventDefault();
    onSeek(Math.min(total, Math.max(0, to)));
  }

  return (
    <div className="grid grid-cols-[76px_minmax(0,1fr)] border bg-card select-none">
      <div className="flex flex-col border-r">
        <div className="flex h-5 items-center px-2 type-tag text-foreground" aria-hidden="true">
          {clock(nowMs)}
        </div>
        {TRACKS.map((t) => (
          <div key={t} className="flex h-5 items-center border-t border-border/70 px-2 type-tag text-muted-foreground">
            {t}
          </div>
        ))}
      </div>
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
        onKeyDown={key}
        className="relative cursor-pointer overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset"
      >
        <div className="relative h-5">
          {ticks.map((t) => (
            <span
              key={t}
              className="absolute inset-y-0 border-l border-border pl-1 type-tag leading-5 text-muted-foreground"
              style={{ left: pct(t, total) }}
            >
              {t > 0 && (1 - t / total) * (width || 1000) >= LABEL_PX ? clock(t) : ""}
            </span>
          ))}
        </div>
        <Tracks marks={marks} total={total} />
        {/* Moved with transform, not left (no layout per frame); placed by `place` above. */}
        <div ref={head} className="pointer-events-none absolute inset-0">
          <div className="absolute inset-y-0 left-0 w-px bg-record">
            <span className="absolute top-0 -left-[3px] size-[7px] bg-record" />
          </div>
        </div>
      </div>
    </div>
  );
}
