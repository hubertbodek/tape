import { useCallback, useEffect, useState, type ReactNode } from "react";
import { CheckIcon, CopyIcon, MinusIcon, PlusIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { api, type AgentList, type AgentStatus } from "../api.ts";
import { native } from "../native.ts";

const PROMPTS = [
  "List my recent Tape recordings",
  "Open my latest Tape recording and tell me what went wrong",
  "Find failed requests and console errors in my latest Tape recording",
];

const MONOGRAM: Record<string, string> = {
  "claude-code": "CC",
  "claude-desktop": "C",
  codex: "Cx",
  cursor: "Cu",
  vscode: "VS",
  other: "…",
};

/** "Connect your agent": registers Tape's MCP server with an agent, or shows how to do it by hand. */
export function ConnectAgent({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex h-[min(720px,calc(100%-2rem))] w-[min(920px,calc(100%-2rem))] max-w-none flex-col gap-0 p-0 sm:max-w-none">
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>Connect your agent</DialogTitle>
          <DialogDescription>Agents read recordings through Tape's MCP server, on this Mac.</DialogDescription>
        </DialogHeader>
        <ConnectBody />
        <DialogFooter className="border-t px-4 py-3">
          <DialogClose render={<Button />}>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ConnectBody() {
  const [data, setData] = useState<AgentList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>("claude-code");

  const load = useCallback(() => {
    api.agents().then(setData, (err: Error) => setError(err.message));
  }, []);
  useEffect(load, [load]);

  const replace = (next: AgentStatus) => setData((d) => d && { ...d, agents: d.agents.map((a) => (a.id === next.id ? next : a)) });

  if (error) {
    return (
      <div className="flex-1 p-6">
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 type-body-sm text-muted-foreground">
        <Spinner />
        Checking your agents…
      </div>
    );
  }

  return (
    <Tabs
      orientation="vertical"
      value={selected}
      onValueChange={(v) => setSelected(String(v))}
      className="min-h-0 flex-1 gap-0 max-md:flex-col"
    >
      <TabsList
        variant="line"
        aria-label="Agents"
        className="h-auto! w-[220px] shrink-0 items-stretch self-stretch justify-start overflow-auto border-r p-2 max-md:w-full max-md:flex-row max-md:border-r-0 max-md:border-b"
      >
        {data.agents.map((a) => (
          <TabsTrigger key={a.id} value={a.id} className="h-auto flex-none gap-2.5 px-2 py-1.5 max-md:w-auto">
            <span className="inline-flex size-6.5 shrink-0 items-center justify-center border bg-muted type-tag text-muted-foreground">
              {MONOGRAM[a.id]}
            </span>
            <span className="flex-1 text-left whitespace-nowrap">{a.name}</span>
            {a.connection === "connected" && <span className="size-1.75 shrink-0 rounded-full bg-success" title="Connected" />}
            {a.connection === "stale" && <span className="size-1.75 shrink-0 rounded-full bg-warning" title="Needs update" />}
          </TabsTrigger>
        ))}
      </TabsList>
      {data.agents.map((a) => (
        <TabsContent key={a.id} value={a.id} className="flex min-h-0 flex-col gap-6.5 overflow-auto px-7 py-6">
          <AgentSteps agent={a} server={data.server} onInstalled={replace} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

function AgentSteps({
  agent,
  server,
  onInstalled,
}: {
  agent: AgentStatus;
  server: AgentList["server"];
  onInstalled: (a: AgentStatus) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [manualOpen, setManualOpen] = useState(!agent.canInstall);
  const connected = agent.connection === "connected";

  async function install() {
    setBusy(true);
    setError(null);
    try {
      const next = await api.installAgent(agent.id);
      onInstalled(next);
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const copy = async (text: string, label = "Copied") => {
    await native.copy(text);
    toast.success(label);
  };

  return (
    <>
      <Step done title="Tape is running">
        <p className="text-muted-foreground">Agents start Tape's MCP server with:</p>
        <code className="block border bg-muted/50 px-2.5 py-1.5 type-code wrap-anywhere text-muted-foreground">
          {[server.command, ...server.args].join(" ")}
        </code>
      </Step>

      <Step done={connected} title={agent.id === "other" ? "Add Tape to your agent" : `Connect to ${agent.name}`}>
        {agent.id !== "other" && (
          <Item variant="outline" className="flex-wrap bg-muted/30">
            <ItemContent className="min-w-48">
              <ItemTitle className="line-clamp-none">{installLine(agent)}</ItemTitle>
              {agent.connection === "stale" && agent.current && (
                <ItemDescription>
                  Now runs <code className="wrap-anywhere">{[agent.current.command, ...agent.current.args].join(" ")}</code>
                </ItemDescription>
              )}
              {done && connected && agent.afterInstall && (
                <ItemDescription className="text-success">Done. {agent.afterInstall}</ItemDescription>
              )}
              {error && <ItemDescription className="line-clamp-none whitespace-pre-wrap text-destructive">{error}</ItemDescription>}
            </ItemContent>
            {agent.canInstall && (
              <ItemActions>
                <Button variant={connected ? "outline" : "default"} disabled={busy} onClick={install}>
                  {/* Both labels share one grid cell, so the button keeps its width while it works. */}
                  <span className="grid">
                    <span className={cn("col-start-1 row-start-1", busy && "invisible")}>
                      {connected ? "Reinstall" : agent.connection === "stale" ? "Update" : `Add to ${agent.name}`}
                    </span>
                    {/* The spinner mounts only while busy: a running animation inside a tab panel holds that panel on
                        screen through a tab switch (Base UI waits for it to finish before unmounting). */}
                    <span className={cn("col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5", !busy && "invisible")}>
                      {busy ? <Spinner /> : <span className="size-4" />}
                      Adding…
                    </span>
                  </span>
                </Button>
              </ItemActions>
            )}
          </Item>
        )}
        <Collapsible open={manualOpen} onOpenChange={setManualOpen} className="border">
          <CollapsibleTrigger render={<Button variant="ghost" className="h-10 w-full justify-between px-4 text-muted-foreground" />}>
            {agent.id === "other" ? "Add this to the agent's MCP config" : "Or, install manually"}
            {manualOpen ? <MinusIcon data-icon="inline-end" /> : <PlusIcon data-icon="inline-end" />}
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-2 px-4 pb-3.5">
            <p className="text-muted-foreground">
              {agent.manual.kind === "command" ? (
                "Run in a terminal:"
              ) : agent.manual.file ? (
                <>
                  Add to <code className="wrap-anywhere">{tilde(agent.manual.file)}</code>:
                </>
              ) : (
                "Most agents take this shape:"
              )}
            </p>
            <div className="relative">
              <pre className="border bg-muted/50 py-2.5 pr-20 pl-3 type-code whitespace-pre-wrap wrap-anywhere">{agent.manual.text}</pre>
              <Button variant="outline" size="xs" className="absolute top-1.5 right-1.5" onClick={() => copy(agent.manual.text)}>
                <CopyIcon data-icon="inline-start" />
                Copy
              </Button>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </Step>

      <Step done={connected} title="Run your first prompt">
        <p className="text-muted-foreground">Ask the agent one of these to check the connection:</p>
        <div className="flex flex-col items-start gap-2">
          {PROMPTS.map((p) => (
            <Button
              key={p}
              variant="outline"
              className="h-auto max-w-full py-1.5 text-left whitespace-normal"
              onClick={() => copy(p, "Prompt copied")}
            >
              <CopyIcon data-icon="inline-start" className="text-muted-foreground" />
              {p}
            </Button>
          ))}
        </div>
      </Step>
    </>
  );
}

function installLine(agent: AgentStatus): string {
  if (!agent.installed) return `${agent.name} is not installed on this Mac.`;
  if (!agent.canInstall) return `Tape cannot find the ${agent.id === "vscode" ? "code" : agent.name} command; use the manual steps.`;
  if (agent.connection === "connected") return `Tape is connected to ${agent.name}.`;
  if (agent.connection === "stale") return `${agent.name} has Tape from another location.`;
  return `Add Tape to ${agent.name}.`;
}

function tilde(path: string): string {
  const m = path.match(/^\/Users\/[^/]+(\/.*)$/);
  return m ? `~${m[1]}` : path;
}

function Step({ done, title, children }: { done?: boolean; title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <h3 className="flex items-center gap-2.5 type-heading">
        <span
          className={cn(
            "inline-flex size-5 shrink-0 items-center justify-center rounded-full border-[1.5px]",
            done && "border-success bg-success text-background",
          )}
        >
          {done && <CheckIcon className="size-3" strokeWidth={3} aria-hidden="true" />}
        </span>
        {title}
      </h3>
      <div className="flex flex-col gap-2.5 pl-7.5 type-body-sm">{children}</div>
    </section>
  );
}
