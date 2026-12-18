// A screenshot's page: the annotated picture, what it is, and the browser context captured with it
// (the page in front, its recent console errors and failed requests). A screenshot is stored like a
// recording, under the same /r/<id> address, so the route asks here which of the two to show.
import { useQueryClient } from "@tanstack/react-query";
import { recordingRef } from "@tape/daemon/refs";
import { PencilIcon } from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Item } from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { api, type IndexedEvent, type Recording as Meta } from "../api.ts";
import { CopyButton } from "../CopyButton.tsx";
import { pasteRef, refMeta, ServerStatus } from "../Upload.tsx";
import { count } from "../format.ts";
import { Header } from "../Header.tsx";
import { StatusBadge } from "../StatusBadge.tsx";
import { RefTokens } from "../RefTokens.tsx";
import { canEditScreenshot, native } from "../native.ts";
import { keys, useEvents, useRecording, useRename } from "../queries.ts";
import { Recording, RESOURCE_LABEL } from "./Recording.tsx";

/** /r/<id>: a recording's player, or a screenshot's page. */
export function RecordingPage({ id, atMs, toMs, eventIndex }: { id: string; atMs?: number; toMs?: number; eventIndex?: number }) {
  const { data: meta } = useRecording(id);
  // Coming from the library, the list already says which it is, so the player's frame never flashes first.
  const listed = useQueryClient()
    .getQueryData<Meta[]>(keys.recordings)
    ?.find((r) => r.id === id);
  if ((meta ?? listed)?.kind === "screenshot") return <Screenshot id={id} eventIndex={eventIndex} />;
  return <Recording id={id} atMs={atMs} toMs={toMs} eventIndex={eventIndex} />;
}

type NetworkEvent = Extract<IndexedEvent, { kind: "network" }>;
type ConsoleEvent = Extract<IndexedEvent, { kind: "console" }>;
type ContextEvent = NetworkEvent | ConsoleEvent;

const NO_EVENTS: IndexedEvent[] = [];
const isContext = (e: IndexedEvent): e is ContextEvent => e.kind === "network" || e.kind === "console";
const MODE_LABEL = { area: "Area", window: "Window", screen: "Full screen" } as const;

function Screenshot({ id, eventIndex }: { id: string; eventIndex?: number }) {
  const metaQuery = useRecording(id);
  const meta = metaQuery.data ?? null;
  const eventsQuery = useEvents(id, meta?.status);
  const events = eventsQuery.data ?? NO_EVENTS;
  // The event a tape://N#i ref points at starts open.
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set(eventIndex === undefined ? [] : [eventIndex]));

  if (metaQuery.isError && !meta) {
    return (
      <>
        <title>Screenshot unavailable · Tape</title>
        <Header />
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Screenshot unavailable</EmptyTitle>
            <EmptyDescription>{metaQuery.error.message}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </>
    );
  }

  const shot = meta?.screenshot;
  const context = events.filter(isContext);
  const errors = context.filter((e) => e.kind === "console").length;
  const failed = context.length - errors;
  const capturedMs = shot && meta ? shot.capturedAtMs - meta.startedAtMs : 0;
  const toggle = (index: number) =>
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(index)) next.add(index);
      return next;
    });

  return (
    <>
      <title>{meta ? `${meta.title || "Screenshot"} · Tape` : "Tape"}</title>
      <Header>
        <span className="flex min-w-0 items-baseline gap-3">
          <span className="min-w-0 truncate type-code text-muted-foreground max-sm:hidden" title={meta ? pasteRef(meta) : undefined}>
            {meta ? recordingRef(refMeta(meta)) : id}
          </span>
          {meta && <Facts meta={meta} />}
        </span>
        <span className="flex-1" />
        {meta && meta.status !== "ready" && <StatusBadge status={meta.status} compact />}
        {meta && canEditScreenshot() && (
          <Button variant="outline" onClick={() => native.editScreenshot(id, meta.number)}>
            <PencilIcon data-icon="inline-start" />
            Edit
          </Button>
        )}
        {meta && <RefTokens meta={meta} />}
        <CopyButton text={meta ? pasteRef(meta) : ""} title={meta ? pasteRef(meta) : undefined} disabled={!meta}>
          Copy ref<span className="max-sm:hidden"> for agent</span>
        </CopyButton>
      </Header>
      <main className="mx-auto flex w-full max-w-[1180px] flex-col gap-4 px-5 pt-4 pb-16">
        {meta ? <TitleInput meta={meta} /> : <Skeleton className="h-[calc(1.75rem+2px)] w-2/3 max-w-96" />}
        {meta && <ServerStatus rec={meta} />}
        {meta?.status === "failed" && (
          <Alert variant="destructive">
            <AlertTitle>This screenshot failed</AlertTitle>
            <AlertDescription className="wrap-anywhere">{meta.error || "The daemon did not record a reason."}</AlertDescription>
          </Alert>
        )}
        {/* The picture's own shape from the start, so the context below does not jump when it loads. */}
        <figure className="flex justify-center rounded-lg border bg-muted" data-testid="screenshot">
          {shot ? (
            <img
              src={api.imageUrl(id, shot.revision)}
              alt={meta?.title || "Screenshot"}
              width={shot.width}
              height={shot.height}
              className="aspect-(--ratio) h-auto max-h-[72vh] w-auto max-w-full object-contain"
              style={{ "--ratio": `${shot.width} / ${shot.height}` } as CSSProperties}
            />
          ) : (
            <Skeleton className="aspect-video w-full" />
          )}
        </figure>

        <section className="flex flex-col gap-2" aria-labelledby="context-heading">
          <h2 id="context-heading" className="type-heading">
            Browser context
          </h2>
          {shot?.page ? (
            <p className="type-body-sm text-muted-foreground" data-testid="screenshot-page">
              {shot.page.title ? `“${shot.page.title}” ` : ""}
              <span className="type-code wrap-anywhere">{shot.page.url}</span>
            </p>
          ) : (
            meta?.status === "ready" && (
              <p className="type-body-sm text-muted-foreground">
                {shot?.app ? `${shot.app} was in front: no browser tab to read.` : "No browser tab was in front."}
              </p>
            )
          )}
          {meta?.status === "processing" && <p className="type-body-sm text-muted-foreground">Asking the browser for the page's errors…</p>}
          {meta?.status === "ready" && eventsQuery.isSuccess && shot?.page && (
            <p className="type-body-sm text-muted-foreground" data-testid="screenshot-context-summary">
              {context.length
                ? `${count(errors)} console ${errors === 1 ? "message" : "messages"} and ${count(failed)} failed ${failed === 1 ? "request" : "requests"} in the minutes before the screenshot.`
                : "No console errors and no failed requests in the minutes before the screenshot."}
            </p>
          )}
          {context.length > 0 && (
            <div className="border-t" role="list">
              {context.map((e) => (
                <ContextRow
                  key={e.index}
                  e={e}
                  beforeMs={capturedMs - e.ms}
                  open={open.has(e.index)}
                  onToggle={() => toggle(e.index)}
                  eventRef={
                    meta?.status === "ready" && (meta.number != null || meta.upload)
                      ? recordingRef(refMeta(meta), { eventIndex: e.index })
                      : undefined
                  }
                />
              ))}
            </div>
          )}
        </section>
      </main>
    </>
  );
}

/** "12 s before", "3 min before", or "at capture" for what happened as the picture was taken. */
function before(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s <= 0) return "at capture";
  return s < 60 ? `${s} s before` : `${Math.round(s / 60)} min before`;
}

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname + u.search;
  } catch {
    return url;
  }
}

function ContextRow(props: { e: ContextEvent; beforeMs: number; open: boolean; onToggle: () => void; eventRef?: string }) {
  const { e, beforeMs, open, onToggle, eventRef } = props;
  const warn = e.kind === "console" && e.level === "warn";
  return (
    <div role="listitem" data-event={e.kind} data-ref={eventRef} className="border-b">
      <Item
        size="xs"
        render={<button type="button" aria-expanded={open} onClick={onToggle} />}
        // oxlint-disable-next-line shadcn/no-restyle -- a dense, borderless event row in three grid columns, as on the recording page
        className="grid grid-cols-[92px_62px_minmax(0,1fr)] items-baseline gap-1.5 border-0 py-1.5 pr-2.5 pl-2.5 text-left hover:bg-muted max-sm:grid-cols-[auto_minmax(0,1fr)] max-sm:gap-x-3"
      >
        <span className="type-tag text-muted-foreground" title={`#${e.index}`}>
          {before(beforeMs)}
        </span>
        <span
          className={cn("truncate type-tag", warn ? "text-warning" : "text-destructive")}
          title={e.kind === "network" ? e.resourceType : undefined}
        >
          {e.kind === "console" ? e.level : (RESOURCE_LABEL[e.resourceType] ?? e.resourceType)}
        </span>
        {/* Under sm the message takes a line of its own: beside two label columns it would get a third of 320px. */}
        <span className={cn("type-body-sm wrap-anywhere max-sm:col-span-full", !open && "line-clamp-3")}>
          {e.kind === "console" ? (
            e.message.slice(0, 400)
          ) : (
            <>
              <span className="mr-1.5 type-code text-destructive">{e.error ?? e.status ?? "…"}</span>
              {e.method} <span className="type-code">{shortUrl(e.url)}</span>
            </>
          )}
        </span>
      </Item>
      {open && (
        <div className="mx-2.5 mb-2 max-h-[340px] overflow-auto rounded-md border bg-background px-2.5 py-2 type-code whitespace-pre-wrap wrap-anywhere">
          {e.kind === "console" ? (
            <>
              <Block title="Message">{e.message}</Block>
              <Block title="Stack">{e.stack}</Block>
              <Block title="Page">{e.pageUrl}</Block>
            </>
          ) : (
            <>
              <Block title="URL">{`${e.method} ${e.url}`}</Block>
              <Block title="Status">
                {e.error ? `failed: ${e.error}` : [e.status, e.statusText].filter(Boolean).join(" ") || "no response"}
              </Block>
              <Block title="Request body">{pretty(e.requestBody)}</Block>
              <Block title={e.responseBodyTruncated ? "Response body (truncated)" : "Response body"}>{pretty(e.responseBody)}</Block>
              <Block title="Page">{e.pageUrl}</Block>
            </>
          )}
          {eventRef && (
            <CopyButton text={eventRef} size="xs" variant="outline" className="mt-2">
              Copy {eventRef}
            </CopyButton>
          )}
        </div>
      )}
    </div>
  );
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

function pretty(body?: string) {
  if (!body) return body;
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

/** When it was taken, how, its size, whether it carries annotations, and the browser that answered. */
function Facts({ meta }: { meta: Meta }) {
  const shot = meta.screenshot;
  const facts = [new Date(meta.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })];
  if (shot?.mode) facts.push(MODE_LABEL[shot.mode]);
  if (shot) facts.push(`${shot.width}×${shot.height}`);
  if (shot?.annotated) facts.push("annotated");
  if (meta.sources?.length) facts.push(meta.sources.map((s) => s.name).join(", "));
  return (
    <div className="flex h-[1lh] min-w-0 flex-wrap gap-x-2 overflow-hidden type-tag text-muted-foreground max-md:hidden" data-slot="facts">
      {facts.map((fact, i) => (
        <span key={fact} className="whitespace-nowrap">
          {i > 0 && <span className="mr-2">·</span>}
          {fact}
        </span>
      ))}
    </div>
  );
}

function TitleInput({ meta }: { meta: Meta }) {
  const rename = useRename(meta.id);
  const saved = meta.title ?? "";
  // Only an edit in progress lives here; otherwise the field shows the cached title, so a rename made elsewhere appears as it lands.
  const [draft, setDraft] = useState<string | null>(null);
  function commit() {
    if (draft === null || draft === saved) return setDraft(null);
    const title = draft;
    rename.mutate(title, {
      onSuccess: () => toast.success("Title saved"),
      onError: (err) => toast.error(`Title not saved: ${err.message}`),
      onSettled: () => setDraft((d) => (d === title ? null : d)),
    });
  }
  return (
    <Input
      aria-label="Screenshot title"
      placeholder="Untitled screenshot"
      dir="auto"
      // oxlint-disable-next-line shadcn/no-restyle -- the title edits in place: it reads as the heading until hovered or focused
      className="-ml-2 h-[calc(1lh+0.25rem+2px)] w-[calc(100%+0.5rem)] truncate border-transparent bg-transparent px-2 py-0.5 type-title! not-focus-visible:not-hover:shadow-none hover:border-input md:type-title! dark:bg-transparent"
      maxLength={200}
      value={draft ?? saved}
      onFocus={() => setDraft((d) => d ?? saved)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}
