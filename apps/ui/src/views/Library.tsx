import { useCallback, useEffect, useState } from "react";
import { CopyIcon, PlugIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { api, useRecordingStream, type Recording } from "../api.ts";
import { TapeMark } from "../brand.tsx";
import { clock, when } from "../format.ts";
import { Header, RecordButton, useHealth } from "../Header.tsx";
import { native } from "../native.ts";
import { Link, navigate } from "../router.tsx";
import { ConnectAgent } from "./ConnectAgent.tsx";
import { SetupBanner } from "./Setup.tsx";

export function Library({ connect = false }: { connect?: boolean }) {
  const [list, setList] = useState<Recording[] | null>(null);
  const health = useHealth();
  const load = useCallback(() => {
    api.recordings().then(setList, () => setList([]));
  }, []);
  useEffect(load, [load]);
  useRecordingStream(load);
  useEffect(() => {
    document.title = "Tape";
  }, []);

  const browsers = health?.extensions ?? [];
  return (
    <>
      <Header>
        <span className="flex-1" />
        {health && (
          <span className="truncate type-body-sm text-muted-foreground max-sm:hidden">
            {browsers.length ? `Browser: ${browsers.map((e) => e.name).join(", ")}` : "No browser extension connected"}
          </span>
        )}
        <Button variant="outline" onClick={() => navigate("/connect")}>
          <PlugIcon data-icon="inline-start" />
          Connect agent
        </Button>
        <RecordButton health={health} />
      </Header>
      <main className="mx-auto flex max-w-[1180px] flex-col gap-1 px-5 pt-6 pb-16">
        <h1 className="type-display">Recordings</h1>
        <p className="type-body text-muted-foreground">
          Give an agent a link; it reads the video, your voiceover and the browser's network and console over MCP.
        </p>
        <SetupBanner />
        {list && !list.length ? (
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
          <div className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
            {list ? list.map((r) => <RecordingCard key={r.id} r={r} />) : [0, 1, 2].map((i) => <CardSkeleton key={i} />)}
          </div>
        )}
      </main>
      <ConnectAgent open={connect} onClose={() => navigate("/")} />
    </>
  );
}

const STATUS_VARIANT = { recording: "record", processing: "warning", failed: "destructive", ready: "outline" } as const;

function RecordingCard({ r }: { r: Recording }) {
  const ready = r.status === "ready";
  return (
    <Card size="sm" className="relative pt-0 transition-shadow hover:ring-foreground/25">
      <div
        className="relative aspect-video bg-muted bg-cover bg-center"
        style={ready ? { backgroundImage: `url('${api.posterUrl(r.id)}')` } : undefined}
      >
        {r.durationMs != null && <Badge className="absolute right-2 bottom-2 bg-black/75 text-white">{clock(r.durationMs)}</Badge>}
      </div>
      <CardHeader>
        <CardTitle className="min-w-0 truncate">
          {/* The link's ::after covers the whole card, so the card opens on click while the copy button stays its own control. */}
          <Link className="no-underline after:absolute after:inset-0" href={`/r/${r.id}`}>
            {r.title || "Untitled recording"}
          </Link>
        </CardTitle>
        <CardDescription className="truncate">
          {when(r.createdAt)}
          {r.transcript?.status === "done" && ` · ${r.transcript.language || ""} transcript`}
        </CardDescription>
        <CardAction className="flex items-center gap-2">
          {!ready && <Badge variant={STATUS_VARIANT[r.status]}>{r.status}</Badge>}
          <Button
            variant="outline"
            size="sm"
            className="relative"
            aria-label="Copy link for an agent"
            onClick={async () => {
              await native.copy(r.link);
              toast.success("Link copied");
            }}
          >
            <CopyIcon data-icon="inline-start" />
            Copy link
          </Button>
        </CardAction>
      </CardHeader>
    </Card>
  );
}

function CardSkeleton() {
  return (
    <Card size="sm" className="pt-0">
      <Skeleton className="aspect-video" />
      <CardHeader>
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-3 w-1/3" />
      </CardHeader>
    </Card>
  );
}
