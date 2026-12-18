import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { CheckIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { api, type AgentList, type AgentStatus } from "../api.ts";
import { AgentIcon } from "../agentIcons.tsx";
import { CopyButton } from "../CopyButton.tsx";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { toast } from "@/components/ui/toast";
import type { RemoteAgentSetup } from "../api.ts";
import { when } from "../format.ts";
import { keys, useAgents, useMintToken, useRevokeToken, useServer, useServerTokens } from "../queries.ts";
import { navigate } from "../router.tsx";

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
        <DialogHeader className="flex-row flex-wrap items-start gap-3 border-b px-6 py-5">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle>Connect your agent</DialogTitle>
            <DialogDescription>
              {where === "mac"
                ? "Agents read recordings through Tape's MCP server, on this Mac."
                : "Agents on another machine read what you send to your Tape Server, over remote MCP."}
            </DialogDescription>
          </div>
          <SegmentedControl aria-label="Where the agent runs" value={where} onValueChange={(v) => v && setWhere(v as "mac" | "remote")}>
            <SegmentedControlItem value="mac">This Mac</SegmentedControlItem>
            <SegmentedControlItem value="remote">Remote machine</SegmentedControlItem>
          </SegmentedControl>
        </DialogHeader>
        {where === "mac" ? <ConnectBody /> : <RemoteBody />}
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
              <div className="flex flex-col gap-2">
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
                  <pre className="rounded-md border bg-muted/50 py-2.5 pr-20 pl-3 type-code whitespace-pre-wrap wrap-anywhere">
                    {agent.manual.text}
                  </pre>
                  <CopyButton text={agent.manual.text} variant="outline" size="xs" className="absolute top-1.5 right-1.5">
                    Copy
                  </CopyButton>
                </div>
              </div>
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
            "inline-flex size-5 shrink-0 items-center justify-center rounded-full border-mark",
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

/**
 * Remote machine: mints a named read token on the Tape Server and shows each agent's setup with the server's URL and
 * that token. The secret is shown once: it lives in this component's state, never in the query cache.
 */
function RemoteBody() {
  const { data: server } = useServer();
  const tokens = useServerTokens({ enabled: !!server?.connected });
  const mint = useMintToken();
  const revoke = useRevokeToken();
  const [name, setName] = useState("");
  const [setup, setSetup] = useState<RemoteAgentSetup | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!server) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 type-body-sm text-muted-foreground">
        <Spinner />
        Checking your server…
      </div>
    );
  }
  if (!server.connected) {
    return (
      <div data-testid="remote-agents" className="flex flex-1 flex-col items-start gap-3 px-7 py-6 type-body-sm">
        <p className="text-muted-foreground">
          An agent on another machine reads recordings from your own Tape Server, not from this Mac. Connect one in Settings first.
        </p>
        <Button variant="outline" onClick={() => navigate("/settings")}>
          Open Settings
        </Button>
      </div>
    );
  }

  function create() {
    setError(null);
    mint.mutate(name.trim(), {
      onSuccess: (next) => {
        setSetup(next);
        setName("");
      },
      onError: (err) => setError(err.message),
    });
  }

  const readers = (tokens.data ?? []).filter((t) => t.kind === "read");
  return (
    <div data-testid="remote-agents" className="flex min-h-0 flex-1 flex-col gap-6.5 overflow-auto px-7 py-6">
      <Step done={!!setup} title="Name the machine">
        <p className="text-muted-foreground">
          Each machine gets a read token of its own, so you can revoke one without the others. It reads only; it cannot send or delete.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="Machine name"
            placeholder="Linux box"
            className="max-w-64"
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            onKeyDown={(e) => e.key === "Enter" && name.trim() && !mint.isPending && create()}
          />
          <Button disabled={!name.trim() || mint.isPending} onClick={create}>
            Create token
          </Button>
        </div>
        {error && <p className="text-destructive">{error}</p>}
      </Step>

      {setup && (
        <Step done title={`Add Tape to an agent on ${setup.token.name}`}>
          <p className="text-muted-foreground">
            The token is shown this once. Run one of these on that machine; it reaches <code className="type-code">{setup.url}</code>.
          </p>
          <div className="flex flex-col gap-4" data-testid="remote-setup">
            {setup.agents.map((a) => (
              <div key={a.id} className="flex flex-col gap-1.5" data-agent={a.id}>
                <h4 className="flex items-center gap-2 type-body-sm font-medium">
                  <AgentIcon id={a.id} className="size-3.5" />
                  {a.name}
                  {a.manual.file && <span className="font-normal text-muted-foreground">· {a.manual.file}</span>}
                </h4>
                <div className="relative">
                  <pre className="rounded-md border bg-muted/50 py-2.5 pr-20 pl-3 type-code whitespace-pre-wrap wrap-anywhere">
                    {a.manual.text}
                  </pre>
                  <CopyButton text={a.manual.text} variant="outline" size="xs" className="absolute top-1.5 right-1.5">
                    Copy
                  </CopyButton>
                </div>
              </div>
            ))}
          </div>
        </Step>
      )}

      <Step done={readers.length > 0} title="Machines that can read">
        {readers.length ? (
          <div className="flex flex-col gap-2">
            {readers.map((t) => (
              <Item key={t.id} variant="outline" size="sm" data-token={t.name}>
                <ItemContent>
                  <ItemTitle>{t.name}</ItemTitle>
                  <ItemDescription>
                    {t.lastUsedAt ? `Last read ${when(t.lastUsedAt)}` : `Created ${when(t.createdAt)}, not used yet`}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={revoke.isPending}
                    onClick={() =>
                      revoke.mutate(t.id, {
                        onSuccess: () => toast.success(`${t.name} can no longer read`),
                        onError: (err) => toast.error(err.message),
                      })
                    }
                  >
                    Revoke
                  </Button>
                </ItemActions>
              </Item>
            ))}
          </div>
        ) : (
          <p className="text-muted-foreground">{tokens.isPending ? "Checking…" : "None yet."}</p>
        )}
      </Step>
    </div>
  );
}
