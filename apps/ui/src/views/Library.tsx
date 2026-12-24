import { formatTimeAnchor } from "@tape/daemon/refs";
import { fold, foldWithOffsets } from "@tape/daemon/search";
import { PlugIcon, SearchIcon, SparklesIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, type Recording, type SearchHit, type SearchResponse, type SearchResult } from "../api.ts";
import { TapeMark } from "../brand.tsx";
import { CopyButton } from "../CopyButton.tsx";
import { pasteRef, UploadMark } from "../Upload.tsx";
import { clock, count, language, when } from "../format.ts";
import { Header, RecordButton } from "../Header.tsx";
import { StatusBadge } from "../StatusBadge.tsx";
import { useDeleteRecording, useHealth, useRecordings, useSearch, useSettings, useSetupReport } from "../queries.ts";
import { Link, navigate, replaceParam, searchParam, useNavigations } from "../router.tsx";
import { ConnectAgent } from "./ConnectAgent.tsx";
import { LocalTitles } from "./LocalTitles.tsx";
import { RetentionNotice } from "./Settings.tsx";
import { SetupBanner } from "./Setup.tsx";

type Kind = "all" | "recording" | "screenshot";
const isScreenshot = (r: Recording) => r.kind === "screenshot";
const KINDS: { id: Kind; label: string }[] = [
  { id: "all", label: "All" },
  { id: "recording", label: "Recordings" },
  { id: "screenshot", label: "Screenshots" },
];
/** What a search result of each kind filter is called: one, many. */
const NOUN: Record<Kind, [string, string]> = {
  all: ["recording", "recordings"],
  recording: ["recording", "recordings"],
  screenshot: ["screenshot", "screenshots"],
};
/** Recordings a search asks for at a time; Show more asks for this many more. */
const PAGE = 50;

export function Library({ connect = false, titles = false }: { connect?: boolean; titles?: boolean }) {
  const all = useRecordings();
  const [kind, setKind] = useState<Kind>("all");
  // The filter exists once there is a screenshot to filter; a library of recordings only looks as it always did.
  const mixed = !!all?.some(isScreenshot);
  const list = all && mixed && kind !== "all" ? all.filter((r) => isScreenshot(r) === (kind === "screenshot")) : all;
  const health = useHealth();
  // The setup banner and the retention notice sit above the list, so it waits for both of their sources.
  const setupPending = useSetupReport().isPending;
  const settingsPending = useSettings().isPending;
  const bannersPending = setupPending || settingsPending;
  // What is typed, kept in the URL too (?q=), so Back from a recording opened from a hit returns to the same results.
  // A navigation (the logo, Back, a dialog) brings its own ?q=. The URL alone cannot hold the box's value: WebKit
  // refuses history calls past 100 in 30 s, and the box would then drop keystrokes.
  const navigations = useNavigations();
  const [typed, setTyped] = useState<{ at: number; q: string } | null>(null);
  const query = typed?.at === navigations ? typed.q : searchParam("q");
  const setQuery = (q: string) => setTyped({ at: navigations, q });
  // The dialogs open over the results, so their URLs keep the search.
  const withQuery = (path: string) => (query ? `${path}?q=${encodeURIComponent(query)}` : path);
  const searching = query.trim().length > 0;
  const settled = useDebounced(query, 200);
  // The URL follows once typing pauses: one history call per search, not one per keystroke.
  useEffect(() => replaceParam("q", settled), [settled]);
  // The daemon filters by kind before it cuts the list, so a screenshot past the first page of matches still shows.
  const shown: Kind = mixed ? kind : "all";
  // Show more asks for another page; a new query or kind starts again from one.
  const [more, setMore] = useState<{ key: string; limit: number } | null>(null);
  const pageKey = `${settled.trim()}|${shown}`;
  const limit = more?.key === pageKey ? more.limit : PAGE;
  const search = useSearch(settled, { limit, kind: shown === "all" ? undefined : shown });
  // The results on screen answer an earlier query while the next one is typed or loads.
  const stale = search.isPlaceholderData || settled.trim() !== query.trim();
  const found = list && search.data ? matchesIn(list, search.data) : [];

  const browsers = health?.extensions ?? [];
  const browserLine = browsers.length ? `Browser: ${browsers.map((e) => e.name).join(", ")}` : "No browser extension connected";
  return (
    <>
      <title>Tape</title>
      <Header>
        <span className="flex-1" />
        {health &&
          (browsers.length ? (
            <span className="min-w-0 truncate type-body-sm text-muted-foreground max-sm:hidden" title={browserLine}>
              {browserLine}
            </span>
          ) : (
            // The way back to the extension step for anyone who left setup before it.
            <Link
              href="/doctor"
              data-testid="no-extension"
              className="min-w-0 truncate type-body-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline max-sm:hidden"
            >
              {browserLine}
            </Link>
          ))}
        <Button variant="outline" aria-label="Local AI titles" onClick={() => navigate(withQuery("/titles"))}>
          <SparklesIcon data-icon="inline-start" className="max-sm:m-0" />
          <span className="max-sm:hidden">Titles</span>
        </Button>
        <Button variant="outline" aria-label="Connect agent" onClick={() => navigate(withQuery("/connect"))}>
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
        {/* Below the setup banner: shown before /api/setup has answered, it would be pushed down when the banner arrives. */}
        {!setupPending && <RetentionNotice />}
        {/* The banners sit above the list, so nothing renders under the heading until /api/setup and /api/settings
            have answered: skeletons drawn first would be pushed down by a banner. */}
        {bannersPending ? null : all && !all.length ? (
          <Empty className="mt-6 rounded-lg border bg-card py-16">
            <EmptyHeader>
              <EmptyMedia>
                <TapeMark className="h-10 text-foreground" />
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
                onKeyDown={(e) => {
                  // Keys that pick or cancel an input method's candidate are not for the search.
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Escape") setQuery("");
                  // The first hit on screen, once the results answer what is typed (a failed search shows none).
                  const first = found[0]?.result.hits[0];
                  if (e.key === "Enter" && !stale && !search.error && first) navigate(first.viewerPath);
                }}
              />
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
            </InputGroup>
            {all && mixed && (
              // Pressed buttons, not tabs: they filter one list and there is no panel to switch.
              <div role="group" aria-label="Show" data-testid="library-kind" className="mt-3 flex gap-1">
                {KINDS.map((k) => (
                  <Button
                    key={k.id}
                    size="sm"
                    variant={kind === k.id ? "secondary" : "ghost"}
                    aria-pressed={kind === k.id}
                    onClick={() => setKind(k.id)}
                  >
                    {k.label}
                    <span className="text-muted-foreground">
                      {count(k.id === "all" ? all.length : all.filter((r) => isScreenshot(r) === (k.id === "screenshot")).length)}
                    </span>
                  </Button>
                ))}
              </div>
            )}
            {list && searching ? (
              <SearchResults
                query={query}
                answered={settled.trim()}
                kind={shown}
                data={search.data}
                found={found}
                stale={stale}
                error={search.error}
                onRetry={() => void search.refetch()}
                onClear={() => setQuery("")}
                onAllKinds={() => setKind("all")}
                onMore={() => setMore({ key: pageKey, limit: limit + PAGE })}
              />
            ) : (
              <div className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-4">
                {list ? list.map((r) => <RecordingCard key={r.id} r={r} />) : [0, 1, 2].map((i) => <CardSkeleton key={i} />)}
                {list && !list.length && (
                  <p className="type-body-sm text-muted-foreground">No recordings yet: the library holds screenshots only.</p>
                )}
              </div>
            )}
          </>
        )}
      </main>
      <ConnectAgent open={connect} onClose={() => navigate(withQuery("/"))} />
      <LocalTitles open={titles} onClose={() => navigate(withQuery("/"))} />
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

type Match = { r: Recording; result: SearchResult };

/** The results for recordings this list holds (the kind filter applies; one the list has not caught up with waits). */
function matchesIn(list: Recording[], data: SearchResponse): Match[] {
  const byId = new Map(list.map((r) => [r.id, r]));
  return data.results.flatMap((result) => {
    const r = byId.get(result.id);
    return r && result.hits.length ? [{ r, result }] : [];
  });
}

const SEARCH_MODE: Record<SearchResponse["mode"], (model?: string) => string> = {
  hybrid: (model) => `Matched by meaning and keywords (${model}).`,
  keyword: () => "Matched by keywords. To also match by meaning, install a local embedding model: ollama pull bge-m3",
  substring: () => "Matched by text.",
};

interface SearchProps {
  /** What is typed. */
  query: string;
  /** The query the results answer, once typing paused. */
  answered: string;
  kind: Kind;
  data?: SearchResponse;
  found: Match[];
  stale: boolean;
  error: Error | null;
  onRetry: () => void;
  onClear: () => void;
  onAllKinds: () => void;
  onMore: () => void;
}

function SearchResults(props: SearchProps) {
  const { data, found, stale, error, kind } = props;
  const [one, many] = NOUN[kind];
  // Read out by screen readers as the results change; the error, the empty state and the cards say it to the eye.
  const status = error
    ? "Search failed"
    : !data || stale
      ? ""
      : found.length
        ? `${count(data.total)} ${data.total === 1 ? `${one} matches` : `${many} match`}`
        : `No ${many} match`;
  return (
    <>
      <p role="status" className="sr-only">
        {status}
      </p>
      <SearchBody {...props} />
    </>
  );
}

/** fetch rejects with a TypeError when nothing answers: "Failed to fetch" in Chromium, "Load failed" in WebKit. */
const searchFailure = (error: Error) =>
  error instanceof TypeError ? "Tape is not answering. Check that it is running, then retry." : error.message;

function SearchBody({ query, answered, kind, data, found, stale, error, onRetry, onClear, onAllKinds, onMore }: SearchProps) {
  if (error)
    return (
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <p className="type-body-sm text-destructive">Search failed: {searchFailure(error)}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  if (!data) return null;
  const many = NOUN[kind][1];
  return (
    <>
      <p className="mt-2 type-body-sm text-muted-foreground" data-search-mode={data.mode}>
        {SEARCH_MODE[data.mode](data.model)}
      </p>
      {found.length ? (
        <div className="mt-3 flex flex-col gap-4">
          {/* Keyed by the query too: a new search starts every card with its first hits, not expanded. */}
          {found.map(({ r, result }) => (
            <SearchResultCard key={`${answered}|${r.id}`} r={r} result={result} query={query} />
          ))}
          {data.total > data.results.length && (
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="outline" size="sm" disabled={stale} onClick={onMore}>
                Show more {many}
              </Button>
              <span className="type-body-sm text-muted-foreground">
                {count(data.results.length)} of {count(data.total)} shown
              </span>
            </div>
          )}
        </div>
      ) : stale ? null : (
        <Empty className="mt-3 rounded-lg border bg-card py-10">
          <EmptyHeader>
            <EmptyTitle className="wrap-anywhere">
              {kind === "all" ? `No matches for “${query.trim()}”` : `No ${many} match “${query.trim()}”`}
            </EmptyTitle>
          </EmptyHeader>
          <EmptyContent className="flex-row flex-wrap justify-center">
            {kind !== "all" && (
              <Button variant="outline" size="sm" onClick={onAllKinds}>
                Show all kinds
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={onClear}>
              Clear search
            </Button>
          </EmptyContent>
        </Empty>
      )}
    </>
  );
}

/** A hit's source, as a word. Requests that failed read as Fetch, whatever loaded them. */
const SOURCE_LABEL: Record<SearchHit["source"], string> = {
  title: "Title",
  voice: "Voice",
  screen: "Screen",
  page: "Page",
  click: "Click",
  error: "Error",
  warning: "Warning",
  request: "Fetch",
};

/** What a hit's ref adds to the recording's: #4 for an event, @0:11 for a moment, the bare ref for the title. */
function anchorOf(hit: SearchHit, r: Recording): string {
  if (hit.event !== undefined) return `#${hit.event}`;
  if (hit.atMs !== undefined) return `@${formatTimeAnchor(hit.atMs)}`;
  return r.number != null ? `tape://${r.number}` : "Ref";
}

const SHOWN_HITS = 3;

/** One recording that matched: its hits as rows, each opening the recording at its event or moment. */
function SearchResultCard({ r, result, query }: { r: Recording; result: SearchResult; query: string }) {
  const [all, setAll] = useState(false);
  const title = r.title || (isScreenshot(r) ? "Untitled screenshot" : "Untitled recording");
  const hits = all ? result.hits : result.hits.slice(0, SHOWN_HITS);
  return (
    <Card size="sm" data-result={r.id}>
      <CardHeader>
        <CardTitle className="min-w-0 truncate" dir="auto" title={title}>
          <Link className="no-underline hover:underline" href={`/r/${r.id}`}>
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
          {r.durationMs != null && ` · ${clock(r.durationMs)}`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul aria-label={`Matches in ${title}`}>
          {/* Lines of one moment share a ref (two lines of screen text in one frame), so the key adds the position. */}
          {hits.map((hit, i) => (
            <li key={`${i}|${hit.ref}`} data-hit={hit.ref} className="flex items-center gap-2 border-t py-1">
              <Link
                href={hit.viewerPath}
                className="grid min-w-0 flex-1 grid-cols-[2.75rem_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 rounded-md px-1.5 py-1.5 no-underline outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring/50 sm:grid-cols-[2.75rem_3.75rem_minmax(0,1fr)]"
              >
                <span className="type-code text-muted-foreground">{hit.atMs !== undefined ? clock(hit.atMs) : ""}</span>
                <span className={hit.source === "error" || hit.source === "request" ? "text-destructive" : "text-muted-foreground"}>
                  {SOURCE_LABEL[hit.source]}
                </span>
                {/* Below the time and source on a phone, beside them from sm up. */}
                <span className="col-span-full wrap-anywhere text-foreground sm:col-span-1" dir="auto">
                  {highlight(hit.snippet, query)}
                </span>
              </Link>
              <CopyButton text={hit.ref} title={hit.ref} variant="outline" size="sm" aria-label={`Copy ${hit.ref}`}>
                <span className="type-code">{anchorOf(hit, r)}</span>
              </CopyButton>
            </li>
          ))}
        </ul>
        {result.totalHits > SHOWN_HITS && (
          <div className="flex flex-wrap items-center gap-2 border-t pt-2">
            <Button variant="ghost" size="sm" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show all ${count(result.totalHits)} matches`}
            </Button>
            {all && result.totalHits > result.hits.length && (
              <span className="type-body-sm text-muted-foreground">The first {result.hits.length}; open the recording for the rest.</span>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The snippet with the query marked: the whole query where it appears, else each of its words. Matched without case
 * or diacritics, like the search ("platnosci" marks "płatności").
 */
function highlight(text: string, query: string): ReactNode {
  const { folded, from } = foldWithOffsets(text);
  const whole = fold(query).replace(/\s+/g, " ").trim();
  const needles = folded.includes(whole) ? [whole] : (whole.match(/[\p{L}\p{N}]+/gu) ?? []);
  const ranges: Array<[number, number]> = [];
  for (const needle of needles) {
    for (let at = folded.indexOf(needle); needle && at !== -1; at = folded.indexOf(needle, at + needle.length)) {
      ranges.push([from[at]!, from[at + needle.length]!]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const out: ReactNode[] = [];
  let pos = 0;
  for (const [start, end] of ranges) {
    if (start < pos) continue;
    out.push(
      text.slice(pos, start),
      <mark key={start} className="rounded-xs bg-foreground/15 text-foreground">
        {text.slice(start, end)}
      </mark>,
    );
    pos = end;
  }
  out.push(text.slice(pos));
  return out;
}

function RecordingCard({ r }: { r: Recording }) {
  const ready = r.status === "ready";
  const shot = isScreenshot(r);
  const title = r.title || (shot ? "Untitled screenshot" : "Untitled recording");
  const transcript = r.transcript?.status === "done" ? `${language(r.transcript.language)} transcript`.trim() : null;
  return (
    <Card
      size="sm"
      draggable
      data-ref={r.ref}
      data-kind={shot ? "screenshot" : "recording"}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", r.ref);
        e.dataTransfer.setData("text/uri-list", r.ref);
        e.dataTransfer.effectAllowed = "copy";
      }}
      className="relative"
    >
      <div data-slot="card-media" className="relative aspect-video bg-muted">
        {/* Lazy, so a library of a thousand recordings does not fetch a thousand posters at once. A missing poster leaves the muted box. */}
        {ready && (
          <img
            // A new element per poster: the one that failed to load hid itself.
            key={r.screenshot?.revision}
            src={api.posterUrl(r.id, r.screenshot?.revision)}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            className="absolute inset-0 size-full object-cover"
            onError={(e) => (e.currentTarget.hidden = true)}
          />
        )}
        {shot ? (
          <Badge variant="overlay" className="absolute right-2 bottom-2">
            Screenshot
          </Badge>
        ) : (
          r.durationMs != null && (
            <Badge variant="overlay" className="absolute right-2 bottom-2">
              {clock(r.durationMs)}
            </Badge>
          )
        )}
        <UploadMark upload={r.upload} className="absolute bottom-2 left-2" />
        {/* The status sits on the poster, which a card that is not ready leaves empty, so the title keeps the row's width. */}
        {!ready && <StatusBadge status={r.status} className="absolute top-2 left-2" />}
        {(ready || r.status === "failed") && <DeleteButton id={r.id} />}
      </div>
      <CardHeader>
        <CardTitle className="min-w-0 truncate" dir="auto" title={title}>
          {/* The link's ::after covers the whole card, so the card opens on click while the copy button stays its own control. */}
          <Link className="no-underline after:absolute after:inset-0" href={`/r/${r.id}`}>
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
        {r.status === "failed" && r.error && (
          <CardDescription className="col-span-full min-w-0 truncate text-destructive" title={r.error}>
            {r.error}
          </CardDescription>
        )}
        <CardAction>
          <CopyButton
            text={pasteRef(r)}
            title={pasteRef(r)}
            variant="outline"
            size="sm"
            className="relative"
            aria-label="Copy ref for an agent"
          >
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
    <span className="absolute top-2 right-2 z-10 opacity-0 group-focus-within/card:opacity-100 group-hover/card:opacity-100 [@media(hover:none)]:opacity-100">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="overlay-destructive"
              size="icon-sm"
              aria-label="Move to Trash"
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
    </span>
  );
}

function CardSkeleton() {
  return (
    <Card size="sm">
      <Skeleton data-slot="card-media" className="aspect-video" />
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
