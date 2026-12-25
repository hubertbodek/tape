// "Connect your agent" → Remote machine: which of the user's other machines may read this library, over their own
// Tailscale network. Adding one makes its token; the setup that holds it is shown once and lives only in this
// component's state, never in the query cache.
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { AgentIcon } from "../agentIcons.tsx";
import { ApiError, type Machine, type MachineRoute, type MachineSetup, type TailnetPeer } from "../api.ts";
import { when } from "../format.ts";
import { useAddMachine, useMachines, useRemoveMachine } from "../queries.ts";
import { ManualSetup, Step } from "./ConnectSteps.tsx";

export function RemoteMachines() {
  const { data, error } = useMachines();
  const add = useAddMachine();
  const [setup, setSetup] = useState<MachineSetup | null>(null);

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
        Looking for your machines…
      </div>
    );
  }

  const { machines, route, peers } = data;
  const noTailscale = route.state === "missing" || route.state === "stopped";
  // The setup of a machine removed meanwhile holds a dead token.
  const shown = setup && machines.some((m) => m.id === setup.machine.id) ? setup : null;

  return (
    <div data-testid="remote-machines" className="flex min-h-0 flex-1 flex-col gap-6.5 overflow-auto px-7 py-6">
      <p className="type-body-sm text-muted-foreground">
        An agent on a machine you add can read every recording and screenshot in Tape, except one still recording. It cannot change or
        delete any. This works while this Mac is awake and Tape is open.
      </p>
      <RouteAlert route={route} />
      {/* The new machine's setup takes the place of the list it was picked from: under a long list nobody would see it. */}
      {shown && (
        <Step title={`Add Tape to an agent on ${shown.machine.name}`}>
          <p className="text-muted-foreground">Do this on {shown.machine.name}. It holds that machine's token, shown only now.</p>
          <AgentSetup key={shown.machine.id} setup={shown} />
          <Button variant="outline" size="sm" className="self-start" onClick={() => setSetup(null)}>
            Add another machine
          </Button>
        </Step>
      )}
      {!shown && !noTailscale && (
        <Step title="Add a machine">
          <AddMachine
            peers={peers.filter((p) => !machines.some((m) => m.name.toLowerCase() === p.name.toLowerCase()))}
            pending={add.isPending ? add.variables : null}
            onAdd={(name, added) =>
              add.mutate(name, {
                onSuccess: (next) => {
                  setSetup(next);
                  added?.();
                },
              })
            }
          />
          {add.error && <Problem error={add.error.message} link={add.error instanceof ApiError ? add.error.link : undefined} />}
        </Step>
      )}
      {(machines.length > 0 || !noTailscale) && (
        <Step done={machines.some((m) => m.lastUsedAt)} title="Machines that can read">
          {machines.length ? <MachineList machines={machines} /> : <p className="text-muted-foreground">None yet.</p>}
        </Step>
      )}
    </div>
  );
}

/** Why other machines cannot reach this Mac, with the way to fix it. Nothing when they can. */
function RouteAlert({ route }: { route: MachineRoute }) {
  if (route.state === "ready") return null;
  if (route.state === "failed") return <Problem error={route.error ?? "Other machines cannot reach this Mac."} link={route.link} />;
  const missing = route.state === "missing";
  return (
    <Alert data-testid="route-alert">
      <AlertTitle>{missing ? "Install Tailscale to reach this Mac" : "Tailscale is not running"}</AlertTitle>
      <AlertDescription>
        <p>
          {missing
            ? "Tailscale connects your own machines privately. Install it here and on the other machine, and sign in to the same account on both."
            : "Open Tailscale on this Mac and sign in. Your machines then show up here."}
        </p>
      </AlertDescription>
      {missing && (
        <Button
          variant="outline"
          size="sm"
          className="mt-1.5 justify-self-start"
          render={<a href="https://tailscale.com/download" target="_blank" rel="noreferrer" />}
        >
          Get Tailscale
        </Button>
      )}
    </Alert>
  );
}

function Problem({ error, link }: { error: string; link?: string }) {
  return (
    <Alert variant="destructive" data-testid="route-alert">
      <AlertDescription>
        <p className="wrap-anywhere">{error}</p>
      </AlertDescription>
      {link && (
        <Button
          variant="outline"
          size="sm"
          className="mt-1.5 justify-self-start"
          render={<a href={link} target="_blank" rel="noreferrer" />}
        >
          Open Tailscale
        </Button>
      )}
    </Alert>
  );
}

function AddMachine({
  peers,
  pending,
  onAdd,
}: {
  peers: TailnetPeer[];
  /** The machine being added; null when none is. */
  pending: string | null;
  onAdd: (name: string, added?: () => void) => void;
}) {
  const [name, setName] = useState("");
  const typed = name.trim();
  const add = () => onAdd(typed, () => setName(""));
  return (
    <>
      {peers.length > 0 && (
        <ItemGroup>
          {peers.map((p) => (
            <Item key={p.name} role="listitem" variant="outline" size="xs" data-peer={p.name}>
              <ItemContent>
                <ItemTitle>{p.name}</ItemTitle>
                <ItemDescription>
                  {[OS_NAMES[p.os.toLowerCase()] ?? p.os, !p.online && "offline"].filter(Boolean).join(" · ")}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button variant="outline" size="sm" aria-label={`Add ${p.name}`} disabled={pending !== null} onClick={() => onAdd(p.name)}>
                  {pending === p.name && <Spinner />}
                  Add
                </Button>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed && pending === null) add();
        }}
      >
        <Input
          aria-label="Machine name"
          placeholder={peers.length ? "Or name another machine" : "Name the machine"}
          className="max-w-64"
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
        />
        <Button type="submit" variant="outline" disabled={!typed || pending !== null}>
          Add machine
        </Button>
      </form>
    </>
  );
}

const OS_NAMES: Record<string, string> = {
  linux: "Linux",
  macos: "macOS",
  windows: "Windows",
  freebsd: "FreeBSD",
};

function AgentSetup({ setup }: { setup: MachineSetup }) {
  return (
    <Tabs defaultValue="claude-code" data-testid="remote-setup">
      <TabsList variant="line" aria-label="Agents" className="h-auto! max-w-full flex-wrap justify-start">
        {setup.agents.map((a) => (
          <TabsTrigger key={a.id} value={a.id} className="flex-none">
            <AgentIcon id={a.id} className="size-3.5" />
            {a.name}
          </TabsTrigger>
        ))}
      </TabsList>
      {setup.agents.map((a) => (
        <TabsContent key={a.id} value={a.id} data-agent={a.id} className="pt-2">
          <ManualSetup manual={a.manual} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

function MachineList({ machines }: { machines: Machine[] }) {
  const remove = useRemoveMachine();
  return (
    <ItemGroup>
      {machines.map((m) => (
        <Item key={m.id} role="listitem" variant="outline" size="xs" data-machine={m.name}>
          <ItemContent>
            <ItemTitle>{m.name}</ItemTitle>
            <ItemDescription>
              {m.lastUsedAt ? `Last read ${when(m.lastUsedAt)}` : `Added ${when(m.createdAt)}, has not read yet`}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Remove ${m.name}`}
              disabled={remove.isPending}
              onClick={() =>
                remove.mutate(m.id, {
                  onSuccess: () => toast.success(`${m.name} can no longer read`),
                  onError: (err) => toast.error(err.message),
                })
              }
            >
              Remove
            </Button>
          </ItemActions>
        </Item>
      ))}
    </ItemGroup>
  );
}
