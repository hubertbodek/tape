import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { LinkIcon, SearchIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Item } from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { api, type IndexedEvent, type Recording as Meta, type TranscriptSegment } from "../api.ts";
import { clock, count } from "../format.ts";
import { Header } from "../Header.tsx";
import { native } from "../native.ts";
import { useEvents, useRecording, useRename, useTranscript } from "../queries.ts";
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

// Stable empties, so the memos below do not recompute on every render while the lists load.
const NO_EVENTS: IndexedEvent[] = [];
const NO_SEGMENTS: TranscriptSegment[] = [];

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
  // Meta, events and transcript load in parallel; the daemon stream refetches them when the recording changes.
  const metaQuery = useRecording(id);
  const meta = metaQuery.data ?? null;
  const eventsQuery = useEvents(id);
  const transcriptQuery = useTranscript(id);
  const events = eventsQuery.data ?? NO_EVENTS;
  const transcript = transcriptQuery.data ?? NO_SEGMENTS;
  // "Nothing here." only once both lists have arrived, so it never flashes before the rows.
  const loaded = eventsQuery.isSuccess && transcriptQuery.isSuccess;
  const [tab, setTab] = useState<Tab>("timeline");
  const [needle, setNeedle] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(0);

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

  const playable = meta && (meta.status === "ready" || meta.status === "processing");
  // Math.max(...events) overflows the call stack past ~100k arguments; a long recording can have that many events.
  const lastMs = () =>
    Math.max(
      events.reduce((m, e) => Math.max(m, e.ms), 0),
      transcript.reduce((m, s) => Math.max(m, s.endMs), 0),
    );
  return (
    <div className="flex h-svh flex-col max-[900px]:h-auto">
      <title>{meta ? `${meta.title || "Recording"} · Tape` : "Tape"}</title>
      <Header>
        <span className="min-w-0 truncate type-code text-muted-foreground">{id}</span>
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
          <span>
            Copy link<span className="max-sm:hidden"> for agent</span>
          </span>
        </Button>
      </Header>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_460px] max-[900px]:grid-cols-1">
        <section className="flex flex-col gap-3 overflow-auto px-5 py-4.5">
          {meta ? (
            <div className="flex flex-col gap-1">
              <TitleInput meta={meta} />
              <Facts meta={meta} />
            </div>
          ) : (
            <TitleSkeleton />
          )}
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
          {meta?.status === "recording" ? (
            <div className="flex min-h-48 items-center justify-center border border-dashed p-6 text-center type-body-sm text-muted-foreground">
              Recording in progress. The video appears here when it stops.
            </div>
          ) : meta?.status === "failed" ? null : (
            <video
              ref={video}
              controls
              preload="metadata"
              playsInline
              // The box takes the recording's shape before the video's metadata arrives, so the strip below never jumps.
              // Until meta loads, 16:10 is the shape of a Mac display, which is what Tape records.
              style={{ aspectRatio: meta?.video?.width && meta.video.height ? `${meta.video.width} / ${meta.video.height}` : "16 / 10" }}
              className="max-h-[calc(100svh-330px)] min-h-48 w-full bg-black"
              src={playable ? api.videoUrl(id) : undefined}
              poster={playable ? api.posterUrl(id) : undefined}
              onTimeUpdate={(e) => setNowMs(e.currentTarget.currentTime * 1000)}
            />
          )}
          {/* Drawn empty while meta loads, so the voiceover card below starts where it ends up. */}
          {(playable || !meta) && (
            <TapeStrip
              durationMs={meta ? (meta.durationMs ?? lastMs()) : 0}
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
            <TabsList
              variant="line"
              aria-label="Events"
              className="h-10! w-full shrink-0 justify-start overflow-x-auto overflow-y-hidden border-b px-2.5 [scrollbar-width:none]"
            >
              {TABS.map((t) => (
                // Equal widths: a count arriving or growing does not push the other tabs along.
                <TabsTrigger key={t.id} value={t.id} className="flex-1">
                  {t.label}
                  {counts[t.id] > 0 && <span className="type-tag text-muted-foreground">{count(counts[t.id])}</span>}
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
                {t.id === tab && loaded && rows.length === 0 && (
                  <Empty>
                    <EmptyHeader>
                      <EmptyDescription className="wrap-anywhere">
                        {needle.trim() ? `No ${t.label.toLowerCase()} events match “${needle.trim()}”.` : "Nothing here."}
                      </EmptyDescription>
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

/** The title field and one line of facts (two on phones), at their loaded heights. */
function TitleSkeleton() {
  return (
    <div className="flex flex-col gap-1" aria-hidden="true">
      <div className="flex h-[30px] items-center">
        <Skeleton className="h-5 w-2/3 max-w-96" />
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex h-[18px] items-center">
          <Skeleton className="h-3 w-full max-w-96" />
        </div>
        <div className="flex h-[18px] items-center sm:hidden">
          <Skeleton className="h-3 w-1/2" />
        </div>
      </div>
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
  return (
    // A textarea that grows with its text, so a 200-character title reads in full. Enter still saves; newlines never get in.
    <Textarea
      aria-label="Recording title"
      placeholder="Untitled recording"
      rows={1}
      dir="auto"
      className="-ml-2 min-h-0 resize-none border-transparent bg-transparent px-2 py-0.5 type-title! not-focus-visible:not-hover:shadow-none hover:border-input md:type-title! dark:bg-transparent"
      maxLength={200}
      value={draft ?? saved}
      onFocus={() => setDraft((d) => d ?? saved)}
      onChange={(e) => setDraft(e.target.value.replace(/\s*\n\s*/g, " "))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        }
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
    // content-visibility skips layout and paint for rows off screen: a long recording has thousands of them.
    <div
      data-event={e.kind}
      className={cn(
        "border-b [contain-intrinsic-size:auto_31px] [content-visibility:auto]",
        now && "bg-record/10 shadow-[inset_2px_0_0_var(--record)]",
      )}
    >
      <Item
        size="xs"
        render={<button type="button" aria-expanded={canOpen(e) ? open : undefined} onClick={() => onSeek(e)} />}
        className="grid grid-cols-[52px_62px_minmax(0,1fr)] items-baseline gap-1.5 border-0 px-2.5 py-1.5 text-left hover:bg-muted"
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
      {open && e.kind !== "say" && (
        <div className="mx-2.5 mb-2 max-h-[340px] overflow-auto border bg-background px-2.5 py-2 type-code whitespace-pre-wrap wrap-anywhere">
          <Detail e={e} />
        </div>
      )}
    </div>
  );
});

// Chrome's resource types run up to 18 characters ("cspviolationreport"); the kind column fits about eight.
const RESOURCE_LABEL: Record<string, string> = {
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
  return e.kind === "network" ? e.resourceType : undefined;
}

function kindLabel(e: Row): string {
  switch (e.kind) {
    case "say":
      return "voice";
    case "network":
      return RESOURCE_LABEL[e.resourceType] ?? e.resourceType;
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

function status(e: Extract<IndexedEvent, { kind: "network" }>): string {
  if (e.error) return `failed: ${e.error}`;
  // No status and no error: the request was still open when the recording stopped (a stream, a long poll).
  const head = e.status != null ? [e.status, e.statusText].filter(Boolean).join(" ") : "no response before the recording stopped";
  return [head, e.durationMs != null && `${Math.round(e.durationMs)} ms`, e.resourceType].filter(Boolean).join(" · ");
}

function Detail({ e }: { e: IndexedEvent }) {
  if (e.kind === "network") {
    return (
      <>
        <Block title="URL">{`${e.method} ${e.url}`}</Block>
        <Block title="Status">{status(e)}</Block>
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
      <Block title="Page">{e.pageUrl}</Block>
      {"selector" in e && <Block title="Selector">{e.selector}</Block>}
    </>
  );
}
