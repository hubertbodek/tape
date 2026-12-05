import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LinkIcon, SearchIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Item } from "@/components/ui/item";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { api, useRecordingStream, type IndexedEvent, type Recording as Meta, type TranscriptSegment } from "../api.ts";
import { clock } from "../format.ts";
import { Header } from "../Header.tsx";
import { native } from "../native.ts";
import { TapeStrip } from "./TapeStrip.tsx";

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

  const seekTo = useCallback((ms: number) => {
    if (video.current) video.current.currentTime = ms / 1000;
    setNowMs(ms);
  }, []);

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
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Recording unavailable</EmptyTitle>
            <EmptyDescription>{error}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </>
    );
  }

  const playable = meta && (meta.status === "ready" || meta.status === "processing");
  return (
    <div className="flex h-svh flex-col max-[900px]:h-auto">
      <Header>
        <span className="truncate type-code text-muted-foreground">{id}</span>
        <span className="flex-1" />
        {meta && meta.status !== "ready" && (
          <Badge variant={meta.status === "processing" ? "warning" : meta.status === "recording" ? "record" : "destructive"}>
            {meta.status}
          </Badge>
        )}
        <Button
          disabled={!meta}
          onClick={async () => {
            if (!meta) return;
            await native.copy(meta.link);
            toast.success("Link copied");
          }}
        >
          <LinkIcon data-icon="inline-start" />
          Copy link for agent
        </Button>
      </Header>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_460px] max-[900px]:grid-cols-1">
        <section className="flex flex-col gap-3 overflow-auto px-5 py-4.5">
          {meta && (
            <div className="flex flex-col gap-1">
              <TitleInput meta={meta} onSaved={() => toast.success("Title saved")} />
              <Facts meta={meta} />
            </div>
          )}
          <video
            ref={video}
            controls
            preload="metadata"
            playsInline
            className="max-h-[calc(100svh-330px)] min-h-48 w-full bg-black"
            src={playable ? api.videoUrl(id) : undefined}
            poster={playable ? api.posterUrl(id) : undefined}
            onTimeUpdate={(e) => setNowMs(e.currentTarget.currentTime * 1000)}
          />
          {playable && (
            <TapeStrip
              durationMs={meta.durationMs ?? Math.max(0, ...events.map((e) => e.ms), ...transcript.map((s) => s.endMs))}
              events={events}
              transcript={transcript}
              nowMs={nowMs}
              onSeek={seekTo}
            />
          )}
          <Card size="sm">
            <CardContent className="flex min-h-6 flex-col gap-0.5">
              <span className="type-label text-muted-foreground">Voiceover</span>
              <span className={cn("type-body", !spoken && "text-muted-foreground")}>{spoken ? spoken.text : "—"}</span>
            </CardContent>
          </Card>
        </section>
        <aside className="flex min-h-0 flex-col border-l bg-card max-[900px]:h-[70vh] max-[900px]:border-t max-[900px]:border-l-0">
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="min-h-0 flex-1 gap-0">
            <TabsList variant="line" aria-label="Events" className="h-10! w-full justify-start border-b px-2.5">
              {TABS.map((t) => (
                <TabsTrigger key={t.id} value={t.id}>
                  {t.label}
                  {counts[t.id] > 0 && <span className="type-tag text-muted-foreground">{counts[t.id]}</span>}
                </TabsTrigger>
              ))}
            </TabsList>
            <div className="border-b p-2.5">
              <InputGroup>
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
            </div>
            {TABS.map((t) => (
              <TabsContent key={t.id} value={t.id} className="min-h-0 overflow-auto">
                {t.id === tab && rows.length === 0 && (
                  <Empty>
                    <EmptyHeader>
                      <EmptyDescription>Nothing here.</EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )}
                {t.id === tab &&
                  rows.map((e) => {
                    const key = keyOf(e);
                    const now = e.kind === "say" ? nowMs >= e.ms && nowMs < e.end : key === currentKey;
                    return <EventRow key={key} e={e} now={now} open={open.has(key)} onSeek={seek} />;
                  })}
              </TabsContent>
            ))}
          </Tabs>
        </aside>
      </div>
    </div>
  );
}

function TitleInput({ meta, onSaved }: { meta: Meta; onSaved: () => void }) {
  const [value, setValue] = useState(meta.title ?? "");
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setValue(meta.title ?? "");
  }, [meta.title, focused]);
  return (
    <Input
      aria-label="Recording title"
      placeholder="Untitled recording"
      className="-ml-2 h-auto border-transparent bg-transparent px-2 py-0.5 type-title! not-focus-visible:not-hover:shadow-none hover:border-input dark:bg-transparent"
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
  );
}

function Facts({ meta }: { meta: Meta }) {
  const f: string[] = [new Date(meta.createdAt).toLocaleString()];
  if (meta.durationMs != null) f.push(clock(meta.durationMs));
  if (meta.video?.width) f.push(`${meta.video.width}×${meta.video.height}`);
  f.push(meta.video?.hasAudio ? "microphone" : "no audio");
  if (meta.transcript?.status)
    f.push(`transcript: ${meta.transcript.status}${meta.transcript.language ? ` (${meta.transcript.language})` : ""}`);
  if (meta.sources?.length) f.push(`browser: ${meta.sources.map((s) => s.name).join(", ")}`);
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 type-body-sm text-muted-foreground">
      {f.map((x) => (
        <span key={x}>{x}</span>
      ))}
    </div>
  );
}

const EventRow = memo(function EventRow({ e, now, open, onSeek }: { e: Row; now: boolean; open: boolean; onSeek: (e: Row) => void }) {
  const tone =
    e.kind === "say"
      ? "text-foreground"
      : failed(e) || (e.kind === "console" && e.level === "error")
        ? "text-destructive"
        : e.kind === "console" && e.level === "warn"
          ? "text-warning"
          : "text-muted-foreground";
  return (
    <div data-event={e.kind} className={cn("border-b", now && "bg-record/10 shadow-[inset_2px_0_0_var(--record)]")}>
      <Item
        size="xs"
        render={<button type="button" aria-expanded={canOpen(e) ? open : undefined} onClick={() => onSeek(e)} />}
        className="grid grid-cols-[52px_62px_minmax(0,1fr)] items-baseline gap-1.5 border-0 px-2.5 py-1.5 text-left hover:bg-muted"
      >
        <span className="type-tag text-muted-foreground" title={e.index != null ? `#${e.index}` : undefined}>
          {clock(e.ms)}
        </span>
        <span className={cn("type-tag", tone)}>{kindLabel(e)}</span>
        <span className={cn("type-body-sm wrap-anywhere", e.kind === "say" && "italic")}>
          <Summary e={e} />
        </span>
      </Item>
      {open && e.kind !== "say" && (
        <div className="mx-2.5 mb-2 max-h-[340px] overflow-auto border bg-background px-2.5 py-2 type-code whitespace-pre-wrap wrap-anywhere">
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
    case "network":
      return (
        <>
          <span className={cn("mr-1.5 type-code", failed(e) ? "text-destructive" : "text-success")}>{e.error ?? e.status ?? "…"}</span>
          {e.method} <span className="type-code">{shortUrl(e.url)}</span>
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
