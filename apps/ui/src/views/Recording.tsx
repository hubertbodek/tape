import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, useRecordingStream, type IndexedEvent, type Recording as Meta, type TranscriptSegment } from "../api.ts";
import { clock } from "../format.ts";
import { Header } from "../Header.tsx";
import { native } from "../native.ts";
import { useToast } from "../toast.tsx";

type Tab = "timeline" | "network" | "console" | "transcript";
type SayRow = { kind: "say"; ms: number; end: number; text: string; index?: undefined };
type Row = IndexedEvent | SayRow;

const TABS: { id: Tab; label: string }[] = [
  { id: "timeline", label: "Timeline" },
  { id: "network", label: "Network" },
  { id: "console", label: "Console" },
  { id: "transcript", label: "Transcript" },
];

const isApi = (e: IndexedEvent) => e.kind === "network" && ["fetch", "xhr", "document", "websocket"].includes(e.resourceType);
const failed = (e: Row) => e.kind === "network" && (!!e.error || e.status === 0 || (e.status ?? 0) >= 400);
const keyOf = (e: Row) => (e.kind === "say" ? `s${e.ms}` : `e${e.index}`);
const canOpen = (e: Row) => e.kind === "network" || e.kind === "console" || e.kind === "click" || e.kind === "input";

function rowsFor(tab: Tab, events: IndexedEvent[], transcript: TranscriptSegment[]): Row[] {
  const say: SayRow[] = transcript.map((s) => ({ kind: "say", ms: s.startMs, end: s.endMs, text: s.text }));
  if (tab === "transcript") return say;
  if (tab === "network") return events.filter((e) => e.kind === "network");
  if (tab === "console") return events.filter((e) => e.kind === "console");
  const tl = events.filter((e) =>
    e.kind === "network" ? isApi(e) || failed(e) : e.kind === "console" ? e.level === "error" || e.level === "warn" : true,
  );
  return [...tl, ...say].sort((a, b) => a.ms - b.ms || (a.kind === "say" ? -1 : 1));
}

export function Recording({ id }: { id: string }) {
  const toast = useToast();
  const video = useRef<HTMLVideoElement>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<IndexedEvent[]>([]);
  const [transcript, setTranscript] = useState<TranscriptSegment[]>([]);
  const [tab, setTab] = useState<Tab>("timeline");
  const [needle, setNeedle] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(0);

  const load = useCallback(async () => {
    try {
      const m = await api.recording(id);
      setMeta(m);
      const [ev, tr] = await Promise.all([api.events(id), api.transcript(id)]);
      setEvents(ev);
      setTranscript(tr);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);
  useRecordingStream((m) => {
    if (m.id === id) load();
  });
  useEffect(() => {
    if (meta) document.title = `${meta.title || "Recording"} · Tape`;
  }, [meta]);

  const counts = useMemo(
    () => ({
      timeline: rowsFor("timeline", events, transcript).length,
      network: rowsFor("network", events, transcript).length,
      console: rowsFor("console", events, transcript).length,
      transcript: transcript.length,
    }),
    [events, transcript],
  );

  const rows = useMemo(() => {
    const q = needle.trim().toLowerCase();
    return rowsFor(tab, events, transcript).filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q));
  }, [tab, events, transcript, needle]);

  // One "current" event: the last one at or before the playhead. Voiceover rows light up while spoken.
  const currentKey = useMemo(() => {
    if (nowMs <= 0) return null;
    let last: Row | null = null;
    for (const e of rows) if (e.kind !== "say" && e.ms <= nowMs) last = e;
    return last ? keyOf(last) : null;
  }, [rows, nowMs]);
  const spoken = transcript.find((s) => nowMs >= s.startMs && nowMs <= s.endMs);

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

  if (error && !meta) {
    return (
      <>
        <Header />
        <div className="empty">{error}</div>
      </>
    );
  }

  const playable = meta && (meta.status === "ready" || meta.status === "processing");
  return (
    <>
      <Header>
        <span className="muted mono">{id}</span>
        <span className="spacer" />
        {meta && meta.status !== "ready" && <span className={`pill ${meta.status}`}>{meta.status}</span>}
        <button
          className="primary"
          disabled={!meta}
          onClick={async () => {
            if (!meta) return;
            await native.copy(meta.link);
            toast("Link copied");
          }}
        >
          Copy link for agent
        </button>
      </Header>
      <div className="rec">
        <section className="stage">
          {meta && <TitleInput meta={meta} onSaved={() => toast("Title saved")} />}
          <video
            ref={video}
            controls
            preload="metadata"
            playsInline
            src={playable ? api.videoUrl(id) : undefined}
            poster={playable ? api.posterUrl(id) : undefined}
            onTimeUpdate={(e) => setNowMs(e.currentTarget.currentTime * 1000)}
          />
          <div className="say">
            <span className="label">Voiceover</span>
            <span className={spoken ? "" : "muted"}>{spoken ? spoken.text : "—"}</span>
          </div>
          {meta && <Facts meta={meta} />}
        </section>
        <aside className="side">
          <nav className="tabs">
            {TABS.map((t) => (
              <button key={t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>
                {t.label}
                <span className="n">{counts[t.id] || ""}</span>
              </button>
            ))}
          </nav>
          <div className="filter">
            <input placeholder="Filter…" value={needle} onChange={(e) => setNeedle(e.target.value)} />
          </div>
          <div className="list">
            {rows.length === 0 && <div className="empty">Nothing here.</div>}
            {rows.map((e) => {
              const key = keyOf(e);
              const now = e.kind === "say" ? nowMs >= e.ms && nowMs < e.end : key === currentKey;
              return <EventRow key={key} e={e} now={now} open={open.has(key)} onSeek={seek} />;
            })}
          </div>
        </aside>
      </div>
    </>
  );
}

function TitleInput({ meta, onSaved }: { meta: Meta; onSaved: () => void }) {
  const [value, setValue] = useState(meta.title ?? "");
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setValue(meta.title ?? "");
  }, [meta.title, focused]);
  return (
    <div className="title-row">
      <input
        placeholder="Untitled recording"
        maxLength={200}
        value={value}
        onFocus={() => setFocused(true)}
        onChange={(e) => setValue(e.target.value)}
        onBlur={async () => {
          setFocused(false);
          if (value === (meta.title ?? "")) return;
          await api.rename(meta.id, value);
          onSaved();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
    </div>
  );
}

function Facts({ meta }: { meta: Meta }) {
  const f: string[] = [new Date(meta.createdAt).toLocaleString()];
  if (meta.durationMs != null) f.push(clock(meta.durationMs));
  if (meta.video?.width) f.push(`${meta.video.width}×${meta.video.height}`);
  f.push(meta.video?.hasAudio ? "microphone" : "no audio");
  if (meta.transcript?.status) f.push(`transcript: ${meta.transcript.status}${meta.transcript.language ? ` (${meta.transcript.language})` : ""}`);
  if (meta.sources?.length) f.push(`browser: ${meta.sources.map((s) => s.name).join(", ")}`);
  return (
    <div className="facts">
      {f.map((x) => (
        <span key={x}>{x}</span>
      ))}
    </div>
  );
}

const EventRow = memo(function EventRow({ e, now, open, onSeek }: { e: Row; now: boolean; open: boolean; onSeek: (e: Row) => void }) {
  const cls = [
    "ev",
    e.kind === "say" && "say",
    (failed(e) || (e.kind === "console" && e.level === "error")) && "err",
    e.kind === "console" && e.level === "warn" && "warn",
    now && "now",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={cls}
      onClick={(ev) => {
        if ((ev.target as HTMLElement).closest(".detail")) return;
        onSeek(e);
      }}
    >
      <span className="t" title={e.index != null ? `#${e.index}` : undefined}>
        {clock(e.ms)}
      </span>
      <span className="k">{kindLabel(e)}</span>
      <span className="x">
        <Summary e={e} />
      </span>
      {open && e.kind !== "say" && (
        <div className="detail">
          <Detail e={e} />
        </div>
      )}
    </div>
  );
});

function kindLabel(e: Row): string {
  switch (e.kind) {
    case "say":
      return "voice";
    case "network":
      return e.resourceType === "document" ? "page" : e.resourceType;
    case "console":
      return e.level;
    case "navigation":
      return "nav";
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
    case "network":
      return (
        <>
          {e.error ? <span className="status">{e.error}</span> : <span className={failed(e) ? "status" : "status ok"}>{e.status ?? "…"}</span>}
          {e.method} <span className="url">{shortUrl(e.url)}</span>
        </>
      );
    case "console":
      return <>{e.message.slice(0, 400)}</>;
    case "navigation":
      return <span className="url">{e.url}</span>;
    case "click":
      return (
        <>
          {e.text ? `“${e.text}” ` : ""}
          <span className="muted mono">{e.selector}</span>
        </>
      );
    case "input":
      return (
        <>
          {e.value} <span className="muted mono">→ {e.selector}</span>
        </>
      );
  }
}

function Block({ title, children }: { title: string; children?: ReactNode }) {
  if (children == null || children === "") return null;
  return (
    <>
      <b>{title}</b>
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

function Detail({ e }: { e: IndexedEvent }) {
  if (e.kind === "network") {
    return (
      <>
        <Block title="URL">{`${e.method} ${e.url}`}</Block>
        <Block title="Status">
          {e.error ? `failed: ${e.error}` : `${e.status} ${e.statusText || ""} · ${Math.round(e.durationMs ?? 0)} ms · ${e.resourceType}`}
        </Block>
        <Block title="Request body">{pretty(e.requestBody)}</Block>
        <Block title="Response body">{pretty(e.responseBody)}</Block>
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
      <Block title="Page">{e.pageUrl}</Block>
      {"selector" in e && <Block title="Selector">{e.selector}</Block>}
    </>
  );
}
