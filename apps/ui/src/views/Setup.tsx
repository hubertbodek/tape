// First-run setup (/setup) and the doctor (/doctor): the same checks, with a fix next to each.
// The daemon reports the models, the extension and the tools (GET /api/setup); the app reports macOS
// permissions over the native bridge; agents come from GET /api/agents. Daemon reads go through queries.ts.
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import {
  CheckIcon,
  ClipboardCopyIcon,
  CopyIcon,
  DownloadIcon,
  FolderOpenIcon,
  PauseIcon,
  PlugIcon,
  RotateCwIcon,
  SettingsIcon,
  SparklesIcon,
} from "lucide-react";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Progress } from "@/components/ui/progress";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { api, type ModelState, type SetupReport, type TitleStatus } from "../api.ts";
import { bytes } from "../format.ts";
import { Header } from "../Header.tsx";
import { canQueryNative, native, type Permission, type Permissions, type PermissionState } from "../native.ts";
import { keys, useAgents, useModelDownload, useSetupReport, useTitles } from "../queries.ts";
import { Link, navigate } from "../router.tsx";
import { ConnectAgent } from "./ConnectAgent.tsx";
import { engineDescription, engineHeading, LocalTitles } from "./LocalTitles.tsx";

/** macOS permissions from the app. undefined while asking; null outside the Tape window. */
function usePermissions(): [Permissions | null | undefined, (p: Permissions | null) => void] {
  const [perms, setPerms] = useState<Permissions | null | undefined>(canQueryNative() ? undefined : null);
  useEffect(() => {
    if (!canQueryNative()) return;
    const load = () => native.permissions().then(setPerms, () => setPerms(null));
    load();
    // Coming back from System Settings focuses the window again.
    window.addEventListener("focus", load);
    document.addEventListener("visibilitychange", load);
    return () => {
      window.removeEventListener("focus", load);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);
  return [perms, setPerms];
}

/** On the library: says when transcripts wait for the model or processing lacks a tool, and links to setup. */
export function SetupBanner() {
  const { data: report } = useSetupReport();
  if (!report) return null;
  const whisper = report.models.find((m) => m.id === "whisper");
  const missingTools = report.tools.filter((t) => !t.path).map((t) => t.name);
  if (whisper?.status === "present" && !missingTools.length) return null;
  return (
    <Alert data-testid="setup-banner" className="mt-4">
      <AlertDescription>
        {whisper?.status !== "present"
          ? whisper?.status === "downloading"
            ? `Downloading the transcription model: ${bytes(whisper.bytes)} of ${whisper.total ? bytes(whisper.total) : "?"}. Transcripts appear when it is done.`
            : "Transcripts wait for the transcription model."
          : `Processing needs ${missingTools.join(", ")}.`}{" "}
        <Link href="/setup" className="font-medium text-foreground underline underline-offset-4">
          Finish setting up Tape
        </Link>
      </AlertDescription>
    </Alert>
  );
}

export function Setup({ doctor }: { doctor: boolean }) {
  const { data: report = null, error } = useSetupReport({ poll: true });
  const [perms, setPerms] = usePermissions();
  const agentsQuery = useAgents();
  const agents = agentsQuery.data?.agents ?? (agentsQuery.isError ? [] : null);
  const titlesQuery = useTitles();
  const [connectOpen, setConnectOpen] = useState(false);
  const qc = useQueryClient();
  // The optional titles section sits between the steps and the footer, so it renders with them, not after.
  const ready = !!report && !!agents && perms !== undefined && !titlesQuery.isPending;

  const whisper = report?.models.find((m) => m.id === "whisper");
  const modelDone = whisper?.status === "present";
  const permsDone = perms ? perms.microphone === "granted" && perms.screen === "granted" : false;
  const extensionDone = !!report?.extension.connected.length;
  const connectedAgents = agents?.filter((a) => a.connection === "connected") ?? [];
  const agentDone = connectedAgents.length > 0;
  const missingTools = report?.tools.filter((t) => !t.path) ?? [];
  const allDone = modelDone && (perms === null || permsDone) && extensionDone && agentDone && !missingTools.length;

  // The app opens on setup at every launch until it is finished or skipped: allowing screen recording makes macOS
  // quit and reopen Tape halfway through, and the extension and agent steps must still be there afterwards.
  useEffect(() => {
    if (!doctor && allDone) native.setupDone();
  }, [doctor, allDone]);
  const leave = () => {
    if (!doctor) native.setupDone();
    navigate("/");
  };

  return (
    <>
      <title>{doctor ? "Doctor · Tape" : "Set up Tape"}</title>
      <Header>
        <span className="flex-1" />
        <Button variant="outline" onClick={leave}>
          Library
        </Button>
      </Header>
      <main className="mx-auto flex max-w-[760px] flex-col gap-6 px-5 pt-6 pb-16">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-3">
            <h1 className="flex-1 type-display">{doctor ? "Doctor" : "Set up Tape"}</h1>
            {doctor && <CopyDiagnostics />}
          </div>
          <p className="type-body text-muted-foreground">
            {doctor
              ? "Everything Tape needs on this Mac, checked now. Each item that is missing has its fix next to it."
              : "Four steps to a recording with your voiceover, the browser's network and console, and an agent that reads it."}
          </p>
        </div>

        {error && (
          <Alert variant="destructive">
            <AlertDescription>Cannot reach the Tape daemon: {error.message}</AlertDescription>
          </Alert>
        )}

        {/* Steps 1 and 3 take their height from the report (model rows, the extension's instructions) and the
            badges from all three sources, so the list waits for them instead of growing under the reader. */}
        {ready ? (
          <ol className="flex flex-col gap-4">
            <Step n={1} done={modelDone} title="Transcription model" testId="setup-model">
              <ModelStep models={report.models} />
            </Step>
            {/* In a browser the permissions are unknown, so no badge rather than a To do that cannot be cleared there. */}
            <Step n={2} done={permsDone} loading={!perms} title="Microphone and screen recording" testId="setup-permissions">
              <PermissionsStep perms={perms} onPerms={setPerms} />
            </Step>
            <Step n={3} done={extensionDone} title="Browser extension" testId="setup-extension">
              <ExtensionStep report={report} />
            </Step>
            <Step n={4} done={agentDone} title="Connect an agent" testId="setup-agent">
              <p className="text-muted-foreground">
                {agentDone
                  ? `Connected to ${connectedAgents.map((a) => a.name).join(", ")}. Paste a recording link into it and ask what went wrong.`
                  : "Agents read recordings through Tape's MCP server. Tape can add it to Claude Code, Claude Desktop, Codex, Cursor, Antigravity and VS Code."}
              </p>
              <div>
                <Button variant={agentDone ? "outline" : "default"} onClick={() => setConnectOpen(true)}>
                  <PlugIcon data-icon="inline-start" />
                  {agentDone ? "Connect another agent…" : "Connect agent…"}
                </Button>
              </div>
            </Step>
          </ol>
        ) : (
          !error && (
            // Shown only when the daemon is slow to answer (a local one answers before this fades in).
            <p data-testid="setup-loading" className="animate-in fill-mode-backwards fade-in delay-500 type-body-sm text-muted-foreground">
              Checking this Mac…
            </p>
          )
        )}

        {ready && titlesQuery.data && <TitlesSection status={titlesQuery.data} />}

        {ready && (doctor || missingTools.length > 0) && <Environment report={report} />}

        {!doctor && ready && (
          <div className="flex items-center gap-3 border-t pt-5">
            <p className="flex-1 type-body-sm text-muted-foreground">
              {allDone ? (
                <>
                  All set. Start a recording from the menu bar icon or with{" "}
                  <KbdGroup>
                    <Kbd>⌃</Kbd>
                    <Kbd>⌥</Kbd>
                    <Kbd>⌘</Kbd>
                    <Kbd>R</Kbd>
                  </KbdGroup>
                  .
                </>
              ) : (
                "You can record before every step is done. What is missing stays here, under Doctor… in the menu and in Settings."
              )}
            </p>
            <Button variant={allDone ? "default" : "outline"} onClick={leave}>
              {allDone ? "Open library" : "Skip for now"}
            </Button>
          </div>
        )}
      </main>
      <ConnectAgent
        open={connectOpen}
        onClose={() => {
          setConnectOpen(false);
          // An agent config may have changed while the dialog was open.
          void qc.invalidateQueries({ queryKey: keys.agents });
        }}
      />
    </>
  );
}

/**
 * Optional, so outside the numbered steps and "All set": which local engine titles new recordings,
 * and the same Local AI titles dialog the library opens.
 */
function TitlesSection({ status }: { status: TitleStatus }) {
  const [open, setOpen] = useState(false);
  const ai = status.active === "apple" || status.active === "ollama";
  return (
    <section data-testid="setup-titles" data-ai={ai} className="flex flex-col gap-2">
      <h2 className="type-label text-muted-foreground">Optional</h2>
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-5 type-body-sm">
        <h3 className="flex items-center gap-3 type-heading">
          <span className="flex-1">Local AI titles</span>
          <Badge variant="outline">{ai ? "On" : "Basic"}</Badge>
        </h3>
        <p className="text-muted-foreground">
          <span className="text-foreground">{engineHeading(status)}.</span> {engineDescription(status)}
        </p>
        <div>
          <Button variant="outline" onClick={() => setOpen(true)}>
            <SparklesIcon data-icon="inline-start" />
            {ai ? "Title settings…" : "Set up local AI titles…"}
          </Button>
        </div>
      </div>
      {/* The dialog reads the same titles query, so what it changes shows here too. */}
      <LocalTitles open={open} onClose={() => setOpen(false)} />
    </section>
  );
}

/** The daemon's part, under a line saying the app's part (version, macOS, permissions) is missing. */
async function fromDaemon(why: string): Promise<string> {
  return `Tape diagnostics, ${new Date().toISOString()}\n\nApp: not checked (${why})\n\n${await api.diagnostics()}\n`;
}

/**
 * Copies the block a bug report needs. In the window the app builds it, exactly like the menu's Copy Diagnostics;
 * in a browser (or an app without that query) it is the daemon's part under a line saying so.
 */
function CopyDiagnostics() {
  const [busy, setBusy] = useState(false);
  async function copy() {
    setBusy(true);
    try {
      if (canQueryNative()) {
        const fromApp = await native.diagnostics().catch(() => null);
        await native.copy(fromApp || (await fromDaemon("this Tape app is too old to add it")));
      } else {
        // Safari allows a clipboard write only while the click is handled, so it starts now and waits for the text.
        const blob = fromDaemon("copied from a browser, not the Tape window").then((t) => new Blob([t], { type: "text/plain" }));
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      }
      toast.success("Diagnostics copied. Paste them into the bug report.");
    } catch (err) {
      toast.error(`Could not copy diagnostics: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button variant="outline" disabled={busy} onClick={copy} data-testid="copy-diagnostics">
      <ClipboardCopyIcon data-icon="inline-start" />
      Copy diagnostics
    </Button>
  );
}

function Step({
  n,
  done,
  loading,
  title,
  testId,
  children,
}: {
  n: number;
  done: boolean;
  loading?: boolean;
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <li data-testid={testId} data-done={done} className="flex flex-col gap-3 rounded-lg border bg-card p-5">
      <h2 className="flex items-center gap-3 type-heading">
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-6 shrink-0 items-center justify-center rounded-full border-mark type-tag",
            done ? "border-success bg-success text-background" : "text-muted-foreground",
          )}
        >
          {done ? <CheckIcon className="size-3.5" strokeWidth={3} /> : n}
        </span>
        <span className="flex-1">{title}</span>
        {!loading && <Badge variant={done ? "outline" : "warning"}>{done ? "Done" : "To do"}</Badge>}
      </h2>
      <div className="flex flex-col gap-3 pl-9 type-body-sm">{children}</div>
    </li>
  );
}

// --- 1. Models ---------------------------------------------------------------------------------

function ModelStep({ models }: { models: ModelState[] }) {
  const download = useModelDownload();
  const busy = download.isPending;
  const todo = models.filter((m) => m.status !== "present");
  const remaining = todo.reduce((sum, m) => sum + Math.max(0, (m.total ?? 0) - m.bytes), 0);
  const partial = todo.some((m) => m.bytes > 0);
  // From the model states alone: they arrive over SSE the moment a download stops, the report's flag only with the next poll.
  const running = models.some((m) => m.status === "downloading" || m.status === "verifying");

  const act = (action: "download" | "pause") => download.mutate(action, { onError: (err) => toast.error(err.message) });

  return (
    <>
      <p className="text-muted-foreground">
        Tape transcribes your voice on this Mac with whisper.cpp. You can record without the model; transcripts of those recordings appear
        once it is downloaded.
      </p>
      <ul className="flex flex-col gap-3">
        {models.map((m) => (
          <ModelRow key={m.id} m={m} />
        ))}
      </ul>
      {todo.length > 0 && (
        <div>
          {running ? (
            <Button variant="outline" disabled={busy} onClick={() => act("pause")}>
              <PauseIcon data-icon="inline-start" />
              Pause
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => act("download")}>
              <DownloadIcon data-icon="inline-start" />
              {partial ? "Resume download" : "Download"}
              {remaining > 0 && <span className="opacity-70">{bytes(remaining)}</span>}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

function ModelRow({ m }: { m: ModelState }) {
  const pct = m.total ? Math.min(100, (m.bytes / m.total) * 100) : 0;
  const status =
    m.status === "present"
      ? "Downloaded"
      : m.status === "downloading"
        ? `${bytes(m.bytes)} of ${m.total ? bytes(m.total) : "?"}`
        : m.status === "verifying"
          ? "Checking SHA-256…"
          : m.status === "failed"
            ? "Failed"
            : m.bytes > 0
              ? `${bytes(m.bytes)} of ${m.total ? bytes(m.total) : "?"} downloaded`
              : `Not downloaded${m.total ? ` · ${bytes(m.total)}` : ""}`;
  return (
    <li data-model={m.id} data-status={m.status} className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{m.label}</span>
        {!m.required && <span className="text-muted-foreground">optional, sharper timestamps</span>}
        <span
          className={cn(
            "ml-auto shrink-0 type-code",
            m.status === "failed" ? "text-destructive" : m.status === "present" ? "text-success" : "text-muted-foreground",
          )}
        >
          {status}
        </span>
      </div>
      {m.status !== "present" && (m.bytes > 0 || m.status === "downloading" || m.status === "verifying") && (
        <Progress value={m.status === "verifying" ? 100 : pct} aria-label={`${m.label} download`} />
      )}
      {/* The download's own words can run long (a whole getaddrinfo error), so they get a line of their own. */}
      {m.status === "failed" && m.error && <p className="type-code wrap-anywhere text-destructive">{m.error}</p>}
      <code className="type-code wrap-anywhere text-muted-foreground">{tilde(m.path)}</code>
    </li>
  );
}

// --- 2. Permissions ----------------------------------------------------------------------------

const PERMISSION_LABEL: Record<Permission, string> = {
  microphone: "Microphone",
  screen: "Screen & System Audio Recording",
};

function PermissionsStep({ perms, onPerms }: { perms: Permissions | null | undefined; onPerms: (p: Permissions | null) => void }) {
  if (perms === null) {
    return (
      <p className="text-muted-foreground">
        macOS keeps these per app, so only the Tape window can check them: menu bar icon → <strong>Doctor…</strong>.
      </p>
    );
  }
  return (
    <>
      <p className="text-muted-foreground">Tape records the display under the pointer and your voice.</p>
      <ul className="flex flex-col divide-y border">
        {(["microphone", "screen"] as const).map((p) => (
          <PermissionRow key={p} permission={p} state={perms?.[p]} onPerms={onPerms} />
        ))}
      </ul>
      {perms?.screen !== "granted" && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="flex-1 text-muted-foreground">
            After you allow screen recording, macOS asks you to quit and reopen Tape. It is safe to do from here.
          </p>
          <Button variant="outline" onClick={() => native.relaunch().catch(bridgeError)}>
            <RotateCwIcon data-icon="inline-start" />
            Quit and reopen Tape
          </Button>
        </div>
      )}
    </>
  );
}

const STATE_LABEL: Record<PermissionState, string> = {
  granted: "Allowed",
  denied: "Not allowed",
  notDetermined: "Not asked yet",
  restricted: "Blocked by a profile",
};

function PermissionRow({
  permission,
  state,
  onPerms,
}: {
  permission: Permission;
  state: PermissionState | undefined;
  onPerms: (p: Permissions | null) => void;
}) {
  const granted = state === "granted";
  async function allow() {
    // The app shows the macOS prompt where it still can, otherwise opens the System Settings pane.
    const next = await native.requestPermission(permission).catch(bridgeError);
    if (next) onPerms(next);
  }
  return (
    <li data-permission={permission} data-state={state ?? "unknown"} className="flex items-center gap-3 px-3 py-2.5">
      <span className="flex-1 font-medium">{PERMISSION_LABEL[permission]}</span>
      <span className={cn("type-code", granted ? "text-success" : "text-muted-foreground")}>{state ? STATE_LABEL[state] : "…"}</span>
      {state && !granted && state !== "restricted" && (
        <Button size="sm" variant="outline" onClick={allow}>
          <SettingsIcon data-icon="inline-start" />
          {state === "notDetermined" ? "Allow" : "Open System Settings"}
        </Button>
      )}
    </li>
  );
}

// --- 3. Extension ------------------------------------------------------------------------------

function ExtensionStep({ report }: { report: SetupReport }) {
  const { connected, folder, storeUrl } = report.extension;
  const copy = async (text: string, label: string) => {
    await native.copy(text);
    toast.success(label);
  };
  if (connected.length) {
    return (
      <p className="text-muted-foreground">
        Connected: {connected.map((s) => s.name).join(", ")}. Network requests and console output from the tab in front go into each
        recording.
      </p>
    );
  }
  const unpackedSteps = (
    <ol className="flex list-decimal flex-col gap-2.5 pl-4 marker:text-muted-foreground">
      <li>
        <span className="flex flex-wrap items-center gap-2">
          Open <code className="type-code">chrome://extensions</code> in the browser
          <Button size="xs" variant="outline" onClick={() => copy("chrome://extensions", "Address copied")}>
            <CopyIcon data-icon="inline-start" />
            Copy address
          </Button>
        </span>
      </li>
      <li>
        Turn on <strong>Developer mode</strong> (top right).
      </li>
      <li>
        Press <strong>Load unpacked</strong> and choose this folder (in the dialog, <Kbd>⌘</Kbd>
        <Kbd>⇧</Kbd>
        <Kbd>G</Kbd> takes a pasted path):
        {folder ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <code data-testid="extension-folder" className="rounded-md border bg-muted/50 px-2.5 py-1.5 type-code wrap-anywhere">
              {folder}
            </code>
            <Button size="xs" variant="outline" onClick={() => copy(folder, "Path copied")}>
              <CopyIcon data-icon="inline-start" />
              Copy path
            </Button>
            {canQueryNative() && (
              <Button size="xs" variant="outline" onClick={() => native.reveal(folder).catch(bridgeError)}>
                <FolderOpenIcon data-icon="inline-start" />
                Show in Finder
              </Button>
            )}
          </div>
        ) : (
          <p className="mt-2 text-destructive">This Tape has no extension folder to load; reinstall Tape.</p>
        )}
      </li>
    </ol>
  );
  return (
    <>
      <p className="text-muted-foreground">
        Captures network requests and console output in Chrome, Helium, Arc, Brave and other Chromium browsers. Open the browser and this
        step turns done on its own.
      </p>
      {storeUrl ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button data-testid="extension-store-link" render={<a href={storeUrl} target="_blank" rel="noreferrer" />}>
              Install from Chrome Web Store
            </Button>
            <Button size="sm" variant="outline" onClick={() => copy(storeUrl, "Link copied")}>
              <CopyIcon data-icon="inline-start" />
              Copy link
            </Button>
          </div>
          {folder && (
            <Accordion>
              <AccordionItem>
                <AccordionTrigger>Developer or offline install (Load unpacked)</AccordionTrigger>
                <AccordionContent>{unpackedSteps}</AccordionContent>
              </AccordionItem>
            </Accordion>
          )}
        </div>
      ) : (
        unpackedSteps
      )}
    </>
  );
}

// --- Environment -------------------------------------------------------------------------------

function Environment({ report }: { report: SetupReport }) {
  const { daemon, tools } = report;
  const checkout = daemon.checkout && [daemon.checkout.branch, daemon.checkout.commit].filter(Boolean).join(" @ ");
  const rows: [string, ReactNode, boolean?][] = [
    ["Daemon", daemon.url],
    ["Data", tilde(daemon.home)],
    ...(checkout ? ([["Checkout", `${checkout} (${tilde(daemon.checkout!.path)})`]] as [string, ReactNode][]) : []),
    ...tools.map((t): [string, ReactNode, boolean] => [t.name, t.path ?? "not found", !t.path]),
  ];
  return (
    <section data-testid="setup-environment" className="flex flex-col gap-2">
      <h2 className="type-label text-muted-foreground">Environment</h2>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 rounded-lg border bg-card p-4 type-code">
        {rows.map(([k, v, bad]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className={cn("wrap-anywhere", bad && "text-destructive")}>{v}</dd>
          </div>
        ))}
      </dl>
      {tools.some((t) => !t.path) && (
        <p className="type-body-sm text-muted-foreground">
          Processing needs ffmpeg and whisper.cpp: <code className="type-code">brew install ffmpeg whisper-cpp</code>
        </p>
      )}
    </section>
  );
}

/** The app answered a bridge call with an error ("no such folder", "refused"). */
function bridgeError(err: Error): null {
  toast.error(err.message);
  return null;
}

function tilde(path: string): string {
  const m = path.match(/^\/Users\/[^/]+(\/.*)$/);
  return m ? `~${m[1]}` : path;
}
