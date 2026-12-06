import { useCallback, useEffect, useState } from "react";
import { CopyIcon, DownloadIcon, MinusIcon, PlusIcon, RefreshCwIcon, ShieldCheckIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { api, useTitleStream, type TitleStatus } from "../api.ts";
import { native } from "../native.ts";

/** Local AI title setup: shows active on-device engine, 1-click Ollama pull, and agent setup prompt. */
export function LocalTitles({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex max-h-[min(680px,calc(100%-2rem))] w-[min(640px,calc(100%-2rem))] max-w-none flex-col gap-0 p-0 sm:max-w-none">
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>Local AI titles</DialogTitle>
          <DialogDescription>Generated on this Mac right after transcription. Nothing leaves your machine.</DialogDescription>
        </DialogHeader>
        {open && <LocalTitlesBody />}
        <DialogFooter className="border-t px-4 py-3">
          <DialogClose render={<Button />}>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function LocalTitlesBody() {
  const [status, setStatus] = useState<TitleStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [startingPull, setStartingPull] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      setStatus(await api.titles());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useTitleStream((next) => {
    setStatus(next);
  });

  const copy = async (text: string, label = "Copied") => {
    await native.copy(text);
    toast.success(label);
  };

  async function pullRecommended() {
    if (!status) return;
    setStartingPull(true);
    setError(null);
    try {
      const next = await api.pullTitleModel(status.ollama.recommendedModel);
      setStatus(next);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStartingPull(false);
    }
  }

  if (!status && error) {
    return (
      <div className="flex-1 p-6">
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-10 type-body-sm text-muted-foreground">
        <Spinner />
        Checking local title engines…
      </div>
    );
  }

  const pulling = status.ollama.pulling;
  const isPulling = !!pulling && !pulling.error;
  const pullPct =
    pulling?.total && pulling.total > 0 && pulling.completed !== undefined
      ? Math.min(100, Math.round((pulling.completed / pulling.total) * 100))
      : null;
  const aiReady = status.active === "apple" || status.active === "ollama";
  const canOneClickPull = status.ollama.running && status.active === "deterministic" && !isPulling;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-6 py-5 type-body-sm">
      <Item variant="outline" className="flex-wrap bg-muted/30">
        <ItemContent className="min-w-48 gap-1">
          <ItemTitle className="flex items-center gap-2 line-clamp-none">
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                aiReady ? "bg-success" : status.active === "deterministic" ? "bg-warning" : "bg-muted-foreground",
              )}
              aria-hidden="true"
            />
            {engineHeading(status)}
          </ItemTitle>
          <ItemDescription className="line-clamp-none">{engineDescription(status)}</ItemDescription>
          {isPulling && (
            <div className="mt-2 flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 type-code text-muted-foreground">
                <span className="truncate">
                  {pulling.model}: {pulling.status}
                </span>
                {pullPct !== null && <span>{pullPct}%</span>}
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn("h-full bg-foreground transition-[width] duration-200", pullPct === null && "w-1/3 animate-pulse")}
                  style={pullPct !== null ? { width: `${pullPct}%` } : undefined}
                />
              </div>
            </div>
          )}
          {pulling?.error && <ItemDescription className="line-clamp-none text-destructive">{pulling.error}</ItemDescription>}
          {error && <ItemDescription className="line-clamp-none text-destructive">{error}</ItemDescription>}
        </ItemContent>
        <ItemActions>
          {canOneClickPull ? (
            <Button disabled={startingPull} onClick={pullRecommended}>
              {startingPull ? <Spinner data-icon="inline-start" /> : <DownloadIcon data-icon="inline-start" />}
              Download {status.ollama.recommendedModel} ({status.ollama.recommendedSize})
            </Button>
          ) : isPulling ? (
            <Button variant="outline" disabled>
              <Spinner data-icon="inline-start" />
              Downloading…
            </Button>
          ) : (
            <Button variant="outline" size="sm" disabled={refreshing} onClick={load}>
              <RefreshCwIcon data-icon="inline-start" className={cn(refreshing && "animate-spin")} />
              Refresh
            </Button>
          )}
        </ItemActions>
      </Item>

      <div className="flex items-start gap-2.5 border bg-muted/20 px-3.5 py-2.5 text-muted-foreground">
        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
        <p>
          Downloading a model fetches public weights only. Your recordings, transcripts, network requests and console logs never leave this
          Mac.
        </p>
      </div>

      {!aiReady && status.active !== "disabled" && (
        <section className="flex flex-col gap-2.5">
          <h3 className="type-heading">Set up with your agent</h3>
          <p className="text-muted-foreground">
            Paste this prompt into Claude Code, Codex or Cursor — it installs the local model and Tape picks it up automatically:
          </p>
          <div className="relative">
            <pre className="border bg-muted/50 py-2.5 pr-24 pl-3 type-code whitespace-pre-wrap wrap-anywhere">
              {status.setup.agentPrompt}
            </pre>
            <Button
              variant="outline"
              size="xs"
              className="absolute top-1.5 right-1.5"
              onClick={() => copy(status.setup.agentPrompt, "Setup prompt copied")}
            >
              <CopyIcon data-icon="inline-start" />
              Copy prompt
            </Button>
          </div>

          <Collapsible open={terminalOpen} onOpenChange={setTerminalOpen} className="border">
            <CollapsibleTrigger render={<Button variant="ghost" className="h-10 w-full justify-between px-4 text-muted-foreground" />}>
              Or run in a terminal
              {terminalOpen ? <MinusIcon data-icon="inline-end" /> : <PlusIcon data-icon="inline-end" />}
            </CollapsibleTrigger>
            <CollapsibleContent className="px-4 pb-3.5">
              <div className="relative">
                <pre className="border bg-muted/50 py-2.5 pr-20 pl-3 type-code whitespace-pre-wrap wrap-anywhere">
                  {status.setup.command}
                </pre>
                <Button
                  variant="outline"
                  size="xs"
                  className="absolute top-1.5 right-1.5"
                  onClick={() => copy(status.setup.command, "Command copied")}
                >
                  <CopyIcon data-icon="inline-start" />
                  Copy
                </Button>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </section>
      )}
    </div>
  );
}

export function engineHeading(s: TitleStatus): string {
  switch (s.active) {
    case "apple":
      return "Apple FoundationModels (on-device)";
    case "ollama":
      return `Local Ollama · ${s.model}`;
    case "disabled":
      return "Auto-titles disabled";
    case "deterministic":
      return "Basic fallback (no local AI model yet)";
  }
}

export function engineDescription(s: TitleStatus): string {
  switch (s.active) {
    case "apple":
      return "macOS on-device language model generates concise titles automatically.";
    case "ollama":
      return `Running locally at ${s.ollama.url}. ${s.ollama.models.length > 1 ? `Installed models: ${s.ollama.models.join(", ")}.` : "New recordings get AI titles automatically."}`;
    case "disabled":
      return "TAPE_AUTO_TITLE is disabled in the daemon environment.";
    case "deterministic":
      if (s.ollama.running) {
        return `Ollama is running at ${s.ollama.url}, with no chat model installed yet. Download ${s.ollama.recommendedModel} for AI titles, or keep using the first voiceover sentence / active tab fallback.`;
      }
      if (s.ollama.installed) {
        return "Ollama is installed on this Mac, but not running. Start it and pull a small model for AI titles, or keep using the voiceover / active tab fallback.";
      }
      return "Using the first spoken sentence or active tab + error. Install Ollama with a small local model (or upgrade to macOS 26 for Apple FoundationModels) for AI titles.";
  }
}
