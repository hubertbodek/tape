import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { api, type AgentList, type AgentStatus } from "../api.ts";
import { AgentIcon } from "../agentIcons.tsx";
import { CopyButton } from "../CopyButton.tsx";
import { keys, useAgents } from "../queries.ts";
import { ManualSetup, Step } from "./ConnectSteps.tsx";
import { RemoteMachines } from "./RemoteMachines.tsx";

const PROMPTS = [
  "List my recent Tape recordings",
  "Inspect tape://latest and tell me what went wrong",
  "Find failed requests and console errors in tape://latest",
];

/** "Connect your agent": registers Tape's MCP server with an agent, or shows how to do it by hand. */
export function ConnectAgent({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [where, setWhere] = useState<"mac" | "remote">("mac");
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex h-[min(720px,calc(100%-2rem))] w-[min(920px,calc(100%-2rem))] max-w-none flex-col gap-0 p-0 sm:max-w-none">
        {/* The dialog's close button takes the top right corner. */}
        <DialogHeader className="flex-row flex-wrap items-center gap-3 border-b py-5 pr-12 pl-6">
          <div className="flex min-w-60 flex-1 flex-col gap-1">
            <DialogTitle>Connect your agent</DialogTitle>
            <DialogDescription>
              {where === "mac"
                ? "Agents read recordings through Tape's MCP server, on this Mac."
                : "Agents on your other machines read this Mac's recordings over Tailscale."}
            </DialogDescription>
          </div>
          <SegmentedControl aria-label="Where the agent runs" value={where} onValueChange={(v) => v && setWhere(v as "mac" | "remote")}>
            <SegmentedControlItem value="mac">This Mac</SegmentedControlItem>
            <SegmentedControlItem value="remote">Remote machine</SegmentedControlItem>
          </SegmentedControl>
        </DialogHeader>
        {where === "mac" ? <ConnectBody /> : <RemoteMachines />}
        <DialogFooter className="border-t px-4 py-3">
          <DialogClose render={<Button />}>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ConnectBody() {
  const qc = useQueryClient();
  const { data, error } = useAgents();
  const [selected, setSelected] = useState<string>("claude-code");

  const replace = async (next: AgentStatus) => {
    // Opening the dialog rechecks the agents (a few hundred ms). A recheck still in flight when Add answers would
    // land after it with the old state, so it is cancelled first.
    await qc.cancelQueries({ queryKey: keys.agents });
    qc.setQueryData<AgentList>(keys.agents, (d) => d && { ...d, agents: d.agents.map((a) => (a.id === next.id ? next : a)) });
  };

  if (error && !data) {
    return (
      <div className="flex-1 p-6">
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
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
          <TabsTrigger key={a.id} value={a.id} className="group/agent h-auto flex-none max-md:w-auto">
            <span className="inline-flex size-6.5 shrink-0 items-center justify-center rounded-md border bg-muted">
              <AgentIcon
                id={a.id}
                className="size-3.5 group-hover/agent:text-(--agent-brand,currentColor) group-data-[selected]/agent:text-(--agent-brand,currentColor)"
              />
            </span>
            <span className="flex-1 text-left whitespace-nowrap">{a.name}</span>
            {a.connection === "connected" && (
              <span className="size-1.75 shrink-0 rounded-full bg-success" title="Connected">
                <span className="sr-only">Connected</span>
              </span>
            )}
            {a.connection === "stale" && (
              <span className="size-1.75 shrink-0 rounded-full bg-warning" title="Needs update">
                <span className="sr-only">Needs update</span>
              </span>
            )}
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
  onInstalled: (a: AgentStatus) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const connected = agent.connection === "connected";

  async function install() {
    setBusy(true);
    setError(null);
    try {
      const next = await api.installAgent(agent.id);
      await onInstalled(next);
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Step done title="Tape is running">
        <p className="text-muted-foreground">Agents start Tape's MCP server with:</p>
        <code className="block rounded-md border bg-muted/50 px-2.5 py-1.5 type-code wrap-anywhere text-muted-foreground">
          {[server.command, ...server.args].join(" ")}
        </code>
      </Step>

      <Step done={connected} title={agent.id === "other" ? "Add Tape to your agent" : `Connect to ${agent.name}`}>
        {agent.id !== "other" && (
          <Item variant="outline" className="flex-wrap">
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
        <Accordion defaultValue={agent.canInstall ? [] : ["manual"]}>
          <AccordionItem value="manual">
            <AccordionTrigger>{agent.id === "other" ? "Add this to the agent's MCP config" : "Or, install manually"}</AccordionTrigger>
            <AccordionContent>
              <ManualSetup manual={agent.manual} />
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </Step>

      <Step done={connected} title="Run your first prompt">
        <p className="text-muted-foreground">Ask the agent one of these to check the connection:</p>
        <div className="flex flex-col items-start gap-2">
          {PROMPTS.map((p) => (
            <CopyButton
              key={p}
              text={p}
              copiedLabel={null}
              variant="outline"
              // oxlint-disable-next-line shadcn/no-restyle -- a prompt that wraps over several lines: the sizes fix one line's height
              className="h-auto max-w-full py-1.5 text-left whitespace-normal"
              iconClassName="text-muted-foreground"
            >
              {p}
            </CopyButton>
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
