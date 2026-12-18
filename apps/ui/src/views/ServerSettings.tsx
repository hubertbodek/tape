// Settings → Server: the owner's Tape Server, where this Mac sends recordings so an agent on another machine reads
// them. The token goes to the daemon once (Test & save) and never comes back: the field stays empty after saving.
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { toast } from "@/components/ui/toast";
import type { ServerConnection, ServerMode } from "../api.ts";
import { bytes, count } from "../format.ts";
import { useDisconnectServer, useSaveServer, useServer } from "../queries.ts";

/** One line of what the server said at the last Test & save. */
function stateLine(server: ServerConnection): string {
  if (!server.connected) return "Not connected. Nothing leaves this Mac.";
  const info = server.info;
  const parts = [`Connected to ${server.url}`];
  if (info) {
    parts.push(`Tape Server ${info.version}`);
    if (info.freeBytes !== undefined) parts.push(`${bytes(info.freeBytes)} free`);
    parts.push(`${count(info.recordings)} recording${info.recordings === 1 ? "" : "s"}`);
  }
  return parts.join(" · ");
}

export function ServerSettings() {
  const { data: server } = useServer();
  const save = useSaveServer();
  const disconnect = useDisconnectServer();
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const urlId = useId();
  const tokenId = useId();

  const url = urlDraft ?? server?.url ?? "";
  const connected = !!server?.connected;
  // A new URL needs its token; the saved one stays for the same URL.
  const needsToken = !connected || url.replace(/\/+$/, "") !== server?.url;

  function testAndSave() {
    setError(null);
    save.mutate(
      { url, ...(token.trim() && { token: token.trim() }) },
      {
        onSuccess: () => {
          setUrlDraft(null);
          setToken("");
          toast.success("Connected to your Tape Server");
        },
        onError: (err) => setError(err.message),
      },
    );
  }

  function setMode(mode: ServerMode) {
    save.mutate({ mode }, { onError: (err) => toast.error(`Could not switch: ${err.message}`) });
  }

  return (
    <section data-testid="settings-server" className="flex flex-col gap-3 rounded-lg border bg-card p-5">
      <h2 className="type-heading">Server</h2>
      <p className="type-body-sm text-muted-foreground">
        Your own Tape Server keeps a private copy of what you send it, so an agent on another machine reads it by its{" "}
        <code className="type-code">tape://r/…</code> ref while this Mac sleeps. Nothing leaves this Mac until you send it, or switch on
        Auto.
      </p>
      {server && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={urlId}>Server URL</FieldLabel>
              <Input
                id={urlId}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="http://my-server:47830"
                value={url}
                onChange={(e) => setUrlDraft(e.currentTarget.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={tokenId}>Owner token</FieldLabel>
              <Input
                id={tokenId}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={connected && !needsToken ? "Saved on this Mac" : "tape-…"}
                value={token}
                onChange={(e) => setToken(e.currentTarget.value)}
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <p
              data-testid="server-state"
              aria-live="polite"
              className={error ? "flex-1 type-body-sm text-destructive" : "flex-1 type-body-sm text-muted-foreground"}
            >
              {error ?? stateLine(server)}
            </p>
            {connected && (
              <Button
                variant="ghost"
                disabled={disconnect.isPending}
                onClick={() =>
                  disconnect.mutate(undefined, {
                    onSuccess: () => {
                      setUrlDraft(null);
                      setToken("");
                      toast.success("Disconnected. Recordings already sent stay on the server.");
                    },
                    onError: (err) => toast.error(err.message),
                  })
                }
              >
                Disconnect
              </Button>
            )}
            <Button disabled={!url.trim() || (needsToken && !token.trim()) || save.isPending} onClick={testAndSave}>
              Test &amp; save
            </Button>
          </div>
          {connected && (
            <div className="border-t pt-4">
              <Field orientation="horizontal" className="flex-wrap items-center">
                <FieldLabel id={`${urlId}-mode`}>Send recordings</FieldLabel>
                <SegmentedControl
                  aria-labelledby={`${urlId}-mode`}
                  value={server.mode}
                  onValueChange={(next) => next && next !== server.mode && setMode(next as ServerMode)}
                >
                  <SegmentedControlItem value="manual">Manual</SegmentedControlItem>
                  <SegmentedControlItem value="auto">Auto</SegmentedControlItem>
                </SegmentedControl>
                <FieldDescription data-testid="server-mode" className="basis-full">
                  {server.mode === "auto"
                    ? "Each new recording and screenshot goes to the server once it is ready. What you had before Auto stays here."
                    : "Nothing is sent until you choose Send & copy ref on a recording or screenshot."}
                </FieldDescription>
              </Field>
            </div>
          )}
        </>
      )}
    </section>
  );
}
