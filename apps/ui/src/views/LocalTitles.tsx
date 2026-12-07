import { useState } from "react";
import { DownloadIcon, MinusIcon, PlusIcon, RefreshCwIcon, ShieldCheckIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { TitleStatus } from "../api.ts";
import { CopyButton } from "../CopyButton.tsx";
import { useSelectTitleModel, useTitleModelPull, useTitles } from "../queries.ts";

/** Local AI title setup: shows active on-device engine, 1-click Ollama pull, and agent setup prompt. */
export function LocalTitles({ open, onClose }: { open: boolean; onClose: () => void }) {
  // The body's height depends on the status (the setup prompt shows only without an AI engine), so the dialog
  // opens once the first answer is in, at its final size, instead of growing from a spinner. A cached answer opens it at once.
  const titles = useTitles({ enabled: open });
  return (
    <Dialog
      open={open && !titles.isPending}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        data-testid="local-titles"
        className="flex max-h-[min(680px,calc(100%-2rem))] w-[min(640px,calc(100%-2rem))] max-w-none flex-col gap-0 p-0 sm:max-w-none"
      >
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>Local AI titles</DialogTitle>
          <DialogDescription>Generated on this Mac right after transcription. Nothing leaves your machine.</DialogDescription>
        </DialogHeader>
        <LocalTitlesBody />
        <DialogFooter className="border-t px-4 py-3">
          <DialogClose render={<Button />}>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function hasRecommendedModel(models: string[], recommended: string): boolean {
  const target = recommended.toLowerCase();
  return models.some((m) => {
    const lower = m.toLowerCase();
    return lower === target || (target === "gemma3:4b" && lower === "gemma3:latest");
  });
}

function LocalTitlesBody() {
  const titles = useTitles();
  const pull = useTitleModelPull();
  const selectModel = useSelectTitleModel();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const status = titles.data;
  const error = pull.error?.message ?? selectModel.error?.message ?? (titles.isRefetchError ? titles.error.message : null);

  if (!status) {
    return (
      <div className="flex-1 p-6">
        <Alert variant="destructive">
          <AlertDescription>{titles.error?.message ?? "Cannot reach the Tape daemon"}</AlertDescription>
        </Alert>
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
  const hasRecommended = hasRecommendedModel(status.ollama.models, status.ollama.recommendedModel);
  const canOneClickPull =
    status.ollama.running && status.active !== "apple" && status.active !== "disabled" && !hasRecommended && !isPulling;
  const showModelPicker = status.active === "ollama" && status.ollama.models.length > 1;
  const selectedModel = status.ollama.selectedModel ?? null;
  const autoModel = status.ollama.models[0];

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
            <Button disabled={pull.isPending} onClick={() => pull.mutate(status.ollama.recommendedModel)}>
              {pull.isPending ? <Spinner data-icon="inline-start" /> : <DownloadIcon data-icon="inline-start" />}
              Download {status.ollama.recommendedModel} ({status.ollama.recommendedSize})
            </Button>
          ) : isPulling ? (
            <Button variant="outline" disabled>
              <Spinner data-icon="inline-start" />
              Downloading…
            </Button>
          ) : (
            <Button variant="outline" size="sm" disabled={titles.isFetching} onClick={() => void titles.refetch()}>
              <RefreshCwIcon data-icon="inline-start" className={cn(titles.isFetching && "animate-spin")} />
              Refresh
            </Button>
          )}
        </ItemActions>
      </Item>

      {showModelPicker && (
        <section data-testid="title-model-picker" className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="type-heading">Ollama model</h3>
            {status.ollama.modelLocked && <span className="type-code text-muted-foreground">Locked by TAPE_OLLAMA_MODEL</span>}
          </div>
          <fieldset className="flex flex-col gap-1" disabled={selectModel.isPending || status.ollama.modelLocked}>
            <legend className="sr-only">Ollama model for local titles</legend>
            <label
              data-title-model="auto"
              className={cn(
                "flex cursor-pointer items-center gap-3 border px-3 py-2 type-body-sm",
                !status.ollama.modelLocked && selectedModel === null
                  ? "border-foreground/40 bg-muted"
                  : "border-transparent hover:bg-muted/60",
                status.ollama.modelLocked && "cursor-not-allowed opacity-60",
              )}
            >
              <input
                type="radio"
                name="title-model"
                className="accent-foreground"
                checked={!status.ollama.modelLocked && selectedModel === null}
                onChange={() => selectModel.mutate(null)}
              />
              <span className="flex-1">
                Auto
                {autoModel && <span className="text-muted-foreground"> ({autoModel})</span>}
              </span>
            </label>
            {status.ollama.models.map((m) => {
              const checked = status.ollama.modelLocked ? status.model === m : selectedModel === m;
              const recommended =
                m.toLowerCase() === status.ollama.recommendedModel.toLowerCase() ||
                (status.ollama.recommendedModel.toLowerCase() === "gemma3:4b" && m.toLowerCase() === "gemma3:latest");
              return (
                <label
                  key={m}
                  data-title-model={m}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 border px-3 py-2 type-body-sm",
                    checked ? "border-foreground/40 bg-muted" : "border-transparent hover:bg-muted/60",
                    status.ollama.modelLocked && "cursor-not-allowed opacity-60",
                  )}
                >
                  <input
                    type="radio"
                    name="title-model"
                    className="accent-foreground"
                    checked={checked}
                    onChange={() => selectModel.mutate(m)}
                  />
                  <span className="flex-1 type-code">
                    {m}
                    {recommended && <span className="font-sans text-muted-foreground"> (recommended)</span>}
                  </span>
                </label>
              );
            })}
          </fieldset>
        </section>
      )}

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
            <CopyButton text={status.setup.agentPrompt} variant="outline" size="xs" className="absolute top-1.5 right-1.5">
              Copy prompt
            </CopyButton>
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
                <CopyButton text={status.setup.command} variant="outline" size="xs" className="absolute top-1.5 right-1.5">
                  Copy
                </CopyButton>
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
      return `Running locally at ${s.ollama.url}. New recordings get AI titles automatically.`;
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
