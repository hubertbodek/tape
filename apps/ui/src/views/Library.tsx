import { PlugIcon, SparklesIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, type Recording } from "../api.ts";
import { TapeMark } from "../brand.tsx";
import { CopyButton } from "../CopyButton.tsx";
import { pasteRef, UploadMark } from "../Upload.tsx";
import { clock, count, language, when } from "../format.ts";
import { Header, RecordButton } from "../Header.tsx";
import { StatusBadge } from "../StatusBadge.tsx";
import { useDeleteRecording, useHealth, useRecordings, useSettings, useSetupReport } from "../queries.ts";
import { Link, navigate } from "../router.tsx";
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
        {/* Below the setup banner: shown before /api/setup has answered, it would be pushed down when the banner arrives. */}
        {!setupPending && <RetentionNotice />}
        {all && mixed && !bannersPending && (
          // Pressed buttons, not tabs: they filter one list and there is no panel to switch.
          <div role="group" aria-label="Show" data-testid="library-kind" className="mt-4 flex gap-1">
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
          <div className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(min(300px,100%),1fr))] gap-4">
            {list ? list.map((r) => <RecordingCard key={r.id} r={r} />) : [0, 1, 2].map((i) => <CardSkeleton key={i} />)}
            {list && !list.length && (
              <p className="type-body-sm text-muted-foreground">No recordings yet: the library holds screenshots only.</p>
            )}
          </div>
        )}
      </main>
      <ConnectAgent open={connect} onClose={() => navigate("/")} />
      <LocalTitles open={titles} onClose={() => navigate("/")} />
    </>
  );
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
