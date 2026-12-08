import { PlugIcon, SearchIcon, SparklesIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, type Recording, type SearchResponse, type SearchResult } from "../api.ts";
import { TapeMark } from "../brand.tsx";
import { CopyButton } from "../CopyButton.tsx";
import { clock, language, when } from "../format.ts";
import { Header, RecordButton } from "../Header.tsx";
import { useDeleteRecording, useHealth, useRecordings, useSearch, useSettings, useSetupReport } from "../queries.ts";
import { Link, navigate } from "../router.tsx";
import { ConnectAgent } from "./ConnectAgent.tsx";
import { LocalTitles } from "./LocalTitles.tsx";
import { RetentionNotice } from "./Settings.tsx";
import { SetupBanner } from "./Setup.tsx";

export function Library({ connect = false, titles = false }: { connect?: boolean; titles?: boolean }) {
  const list = useRecordings();
  const health = useHealth();
  // The setup banner and the retention notice sit above the list, so it waits for both of their sources.
  const setupPending = useSetupReport().isPending;
  const settingsPending = useSettings().isPending;
  const bannersPending = setupPending || settingsPending;
  const [query, setQuery] = useState("");
  const searching = query.trim().length > 0;
  const settled = useDebounced(query, 200);
  const search = useSearch(settled);

  const browsers = health?.extensions ?? [];
  const browserLine = browsers.length ? `Browser: ${browsers.map((e) => e.name).join(", ")}` : "No browser extension connected";
  return (
    <>
      <title>Tape</title>
      <Header>
        <span className="flex-1" />
        {health && (
          <span className="min-w-0 truncate type-body-sm text-muted-foreground max-sm:hidden" title={browserLine}>
            {browserLine}
          </span>
        )}
        <Button variant="outline" aria-label="Local AI titles" onClick={() => navigate("/titles")}>
          <SparklesIcon data-icon="inline-start" className="max-sm:m-0" />
          <span className="max-sm:hidden">Titles</span>
        </Button>
        <Button variant="outline" aria-label="Connect agent" onClick={() => navigate("/connect")}>
          <PlugIcon data-icon="inline-start" className="max-sm:m-0" />
          <span className="max-sm:hidden">Connect agent</span>
        </Button>
        <RecordButton health={health} />
      </Header>
      <main className="mx-auto flex max-w-[1180px] flex-col gap-1 px-5 pt-6 pb-16">
        <h1 className="type-display">Recordings</h1>
        <p className="type-body text-muted-foreground">
          Give an agent a <code className="type-code">tape://</code> ref; it reads the video, your voiceover and the browser's network and
          console over MCP.
        </p>
        <SetupBanner />
        <RetentionNotice />
        {/* The banners sit above the list, so nothing renders under the heading until /api/setup and /api/settings
            have answered: skeletons drawn first would be pushed down by a banner. */}
        {bannersPending ? null : list && !list.length ? (
          <Empty className="mt-6 border bg-card py-16">
            <EmptyHeader>
              <EmptyMedia className="text-[40px] text-foreground">
                <TapeMark />
              </EmptyMedia>
              <EmptyTitle>Nothing on tape yet</EmptyTitle>
              <EmptyDescription>
                Start one from the Tape menu bar icon or with{" "}
                <KbdGroup>
                  <Kbd>⌃</Kbd>
                  <Kbd>⌥</Kbd>
                  <Kbd>⌘</Kbd>
                  <Kbd>R</Kbd>
                </KbdGroup>
                .
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            {/* Drawn with the skeletons too: appearing with the cards would push them down. */}
            <InputGroup className="mt-4 sm:max-w-md">
              <InputGroupInput
                type="search"
                aria-label="Search recordings"
                placeholder="Search what was said, shown or broken…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setQuery("")}
              />
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
            </InputGroup>
            {list && searching ? (
              <SearchResults
                list={list}
                query={query}
                data={search.data}
                stale={search.isPlaceholderData || settled.trim() !== query.trim()}
                error={search.error}
              />
            ) : (
              <div className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-4">
                {list ? list.map((r) => <RecordingCard key={r.id} r={r} />) : [0, 1, 2].map((i) => <CardSkeleton key={i} />)}
              </div>
            )}
          </>
        )}
      </main>
      <ConnectAgent open={connect} onClose={() => navigate("/")} />
      <LocalTitles open={titles} onClose={() => navigate("/")} />
    </>
  );
}

/** `value`, once it has stopped changing for `ms`: a search runs when typing pauses, not on every key. */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

const SEARCH_MODE: Record<SearchResponse["mode"], (model?: string) => string> = {
  hybrid: (model) => `Matched by meaning and keywords (${model}).`,
  keyword: () => "Matched by keywords. To also match by meaning, install a local embedding model: ollama pull bge-m3",
  substring: () => "Matched by text.",
};

/** The cards that match, each opening at its best moment. Results for recordings this list does not hold yet are left out. */
function SearchResults({
  list,
  query,
  data,
  stale,
  error,
}: {
  list: Recording[];
  query: string;
  data?: SearchResponse;
  /** `data` answers an earlier query while this one loads. */
  stale: boolean;
  error: Error | null;
}) {
  if (error) return <p className="mt-3 type-body-sm text-destructive">Search failed: {error.message}</p>;
  if (!data) return null;
  const byId = new Map(list.map((r) => [r.id, r]));
  const hits = data.results.flatMap((m) => {
    const r = byId.get(m.id);
    return r ? [{ r, m }] : [];
  });
  return (
    <>
      <p className="mt-2 type-body-sm text-muted-foreground" data-search-mode={data.mode}>
        {SEARCH_MODE[data.mode](data.model)}
      </p>
      {hits.length ? (
        <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-4">
          {hits.map(({ r, m }) => (
            <RecordingCard key={r.id} r={r} match={m} />
          ))}
        </div>
      ) : stale ? null : (
        <p className="mt-3 type-body">No recordings match “{query.trim()}”.</p>
      )}
    </>
  );
}

const STATUS_VARIANT = {
  recording: "record",
  processing: "warning",
  failed: "destructive",
  ready: "outline",
} as const;

function RecordingCard({ r, match }: { r: Recording; match?: SearchResult }) {
  const ready = r.status === "ready";
  const ref = match?.ref ?? r.ref;
  const title = r.title || "Untitled recording";
  const transcript = r.transcript?.status === "done" ? `${language(r.transcript.language)} transcript`.trim() : null;
  return (
    <Card
      size="sm"
      draggable
      data-ref={ref}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", ref);
        e.dataTransfer.setData("text/uri-list", ref);
        e.dataTransfer.effectAllowed = "copy";
      }}
      className="relative pt-0 transition-shadow hover:ring-foreground/25"
    >
      <div className="relative aspect-video bg-muted">
        {/* Lazy, so a library of a thousand recordings does not fetch a thousand posters at once. A missing poster leaves the muted box. */}
        {ready && (
          <img
            src={api.posterUrl(r.id)}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            className="absolute inset-0 size-full object-cover"
            onError={(e) => (e.currentTarget.hidden = true)}
          />
        )}
        {r.durationMs != null && <Badge className="absolute right-2 bottom-2 bg-black/75 text-white">{clock(r.durationMs)}</Badge>}
        {(ready || r.status === "failed") && <DeleteButton id={r.id} />}
      </div>
      <CardHeader>
        <CardTitle className="min-w-0 truncate" dir="auto" title={title}>
          {/* The link's ::after covers the whole card, so the card opens on click while the copy button stays its own control. */}
          <Link className="no-underline after:absolute after:inset-0" href={match?.viewerPath ?? `/r/${r.id}`}>
            {title}
          </Link>
        </CardTitle>
        <CardDescription className="min-w-0 truncate">
          {r.number != null && (
            <>
              <span className="type-code">#{r.number}</span>
              {" · "}
            </>
          )}
          {when(r.createdAt)}
          {transcript && ` · ${transcript}`}
        </CardDescription>
        {match && (
          <CardDescription className="col-span-full line-clamp-2 min-w-0 text-foreground" dir="auto" title={match.snippet}>
            {match.atMs !== undefined && <span className="type-code text-muted-foreground">{clock(match.atMs)} </span>}
            {match.snippet}
          </CardDescription>
        )}
        {r.status === "failed" && r.error && (
          <CardDescription className="col-span-full min-w-0 truncate text-destructive" title={r.error}>
            {r.error}
          </CardDescription>
        )}
        <CardAction className="flex items-center gap-2">
          {!ready && <Badge variant={STATUS_VARIANT[r.status]}>{r.status}</Badge>}
          <CopyButton text={ref} title={ref} variant="outline" size="sm" className="relative" aria-label="Copy ref for an agent">
            Copy ref
          </CopyButton>
        </CardAction>
      </CardHeader>
    </Card>
  );
}

/**
 * Moves the recording to the macOS Trash, so a slip is undone from Finder: no confirmation. Recording and processing
 * cards have none; the daemon still writes into their folder. It sits on the poster's corner, so it takes no width from
 * the title, and shows on hover or focus, so a grid of cards does not read as a grid of trash cans; always shown where
 * there is no hover. Above the title link's ::after, which covers the card.
 */
function DeleteButton({ id }: { id: string }) {
  const remove = useDeleteRecording();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Move to Trash"
            className="absolute top-2 right-2 z-10 bg-black/75 text-white opacity-0 group-focus-within/card:opacity-100 group-hover/card:opacity-100 hover:bg-destructive hover:text-white [@media(hover:none)]:opacity-100"
            onClick={() =>
              remove.mutate(id, {
                onSuccess: () => toast.success("Moved to the Trash"),
                onError: (err) => toast.error(`Could not delete: ${err.message}`),
              })
            }
          />
        }
      >
        <Trash2Icon />
      </TooltipTrigger>
      <TooltipContent side="bottom">Move to Trash</TooltipContent>
    </Tooltip>
  );
}

function CardSkeleton() {
  return (
    <Card size="sm" className="pt-0">
      <Skeleton className="aspect-video" />
      {/* Line boxes at the loaded card's heights (title 20px, date 18px), so the grid does not grow when cards arrive. */}
      <CardHeader>
        <div className="flex h-5 items-center">
          <Skeleton className="h-4 w-2/3" />
        </div>
        <div className="flex h-[18px] items-center">
          <Skeleton className="h-3 w-1/3" />
        </div>
      </CardHeader>
    </Card>
  );
}
