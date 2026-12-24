import { useState } from "react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldLabel, FieldTitle } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Kbd } from "@/components/ui/kbd";
import { toast } from "@/components/ui/toast";
import type { Recording, RetentionDays } from "../api.ts";
import { count, day } from "../format.ts";
import { Header } from "../Header.tsx";
import { canSetCaptureHotkey } from "../native.ts";
import { useCaptureHotkey, useChangeCaptureHotkey, useRecordings, useSaveSettings, useServer, useSettings } from "../queries.ts";
import { Link, navigate } from "../router.tsx";
import { ServerSettings } from "./ServerSettings.tsx";

const DAY_MS = 86_400_000;

/** The choices, in the order Settings shows them. The daemon refuses anything else. */
const CHOICES: { days: RetentionDays; label: string }[] = [
  { days: 7, label: "1 week" },
  { days: 14, label: "2 weeks" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: null, label: "Never" },
];
const DEFAULT_DAYS: RetentionDays = 14;
const choiceKey = (days: RetentionDays): string => (days === null ? "never" : String(days));

export const retentionLabel = (days: RetentionDays): string => CHOICES.find((c) => c.days === days)?.label ?? `${days} days`;

const plural = (n: number, one: string) => `${count(n)} ${one}${n === 1 ? "" : "s"}`;

/** The daemon's rule (core/retention.ts): older than the limit, counted from creation, and not recording or processing. */
function pastLimit(list: Recording[], days: RetentionDays, at = Date.now()): number {
  if (days === null) return 0;
  const cutoff = at - days * DAY_MS;
  return list.filter((r) => r.status !== "recording" && r.status !== "processing" && Date.parse(r.createdAt) < cutoff).length;
}

export function Settings() {
  const { data: settings = null, error } = useSettings();
  const list = useRecordings();
  const server = useServer();
  const saveSettings = useSaveSettings();
  const [draft, setDraft] = useState<RetentionDays | undefined>(undefined);
  const saving = saveSettings.isPending;

  const saved = settings?.retentionDays;
  const choice = draft === undefined ? saved : draft;
  const dirty = settings !== null && choice !== saved;
  const moving = list && choice !== undefined ? pastLimit(list, choice) : 0;

  async function save() {
    if (choice === undefined) return;
    try {
      await saveSettings.mutateAsync({ retentionDays: choice });
      setDraft(undefined);
      toast.success(
        moving && choice !== null ? `Saved. ${plural(moving, "recording")} ${moving === 1 ? "goes" : "go"} to the Trash.` : "Saved",
      );
    } catch (err) {
      toast.error(`Could not save: ${(err as Error).message}`);
    }
  }

  return (
    <>
      <title>Settings · Tape</title>
      <Header>
        <span className="flex-1" />
        <Button variant="outline" onClick={() => navigate("/")}>
          Library
        </Button>
      </Header>
      <main className="mx-auto flex max-w-[760px] flex-col gap-6 px-5 pt-6 pb-16">
        <div className="flex flex-col gap-1">
          <h1 className="type-display">Settings</h1>
          <p className="type-body text-muted-foreground">Kept by Tape on this Mac, for the app, the browser and agents alike.</p>
        </div>

        {error && (
          <Alert variant="destructive">
            <AlertDescription>Cannot reach the Tape daemon: {error.message}</AlertDescription>
          </Alert>
        )}

        <section data-testid="settings-retention" className="flex flex-col gap-3 rounded-lg border bg-card p-5">
          <h2 className="type-heading">Data retention</h2>
          <p className="type-body-sm text-muted-foreground">
            Recordings hold video, your voice and the browser's network and console. Tape moves those older than this to the Trash, the way
            Delete does, so you can still put one back from there. A recording that is recording or processing is never moved.
          </p>
          {/* The choices, their counts, the grace-period line and the preview take their text from both sources, so the
              section waits for them instead of growing under the reader (the same rule as /setup). */}
          {settings && list ? (
            <>
              <RadioGroup
                aria-label="Keep recordings for"
                disabled={saving}
                value={choice === undefined ? null : choiceKey(choice)}
                onValueChange={(v) => {
                  const next = CHOICES.find((c) => choiceKey(c.days) === v);
                  if (next) setDraft(next.days);
                }}
              >
                {CHOICES.map((c) => (
                  <FieldLabel key={choiceKey(c.days)} data-retention={choiceKey(c.days)}>
                    <Field orientation="horizontal">
                      <RadioGroupItem value={choiceKey(c.days)} />
                      <FieldContent>
                        <FieldTitle className="flex-wrap">
                          <span className="whitespace-nowrap">{c.label}</span>
                          {c.days === DEFAULT_DAYS && <span className="text-muted-foreground">(default)</span>}
                        </FieldTitle>
                      </FieldContent>
                      {c.days !== null && pastLimit(list, c.days) > 0 && (
                        <span className="shrink-0 type-body-sm text-muted-foreground">
                          {count(pastLimit(list, c.days))} older than this
                        </span>
                      )}
                    </Field>
                  </FieldLabel>
                ))}
              </RadioGroup>
              {/* Kept while a choice is pending, so picking one does not pull the Save button up under the pointer. */}
              {settings.retentionStartsAt && (
                <p data-testid="retention-starts" className="type-body-sm text-muted-foreground">
                  This library is older than the setting, so nothing is moved before {day(settings.retentionStartsAt)}
                  {saved !== undefined && pastLimit(list, saved, Date.parse(settings.retentionStartsAt))
                    ? `. Then ${plural(pastLimit(list, saved, Date.parse(settings.retentionStartsAt)), "recording")} go to the Trash.`
                    : "."}{" "}
                  Saving a choice applies it now.
                </p>
              )}
              <div className="flex items-center gap-3 border-t pt-4">
                <p data-testid="retention-preview" className="flex-1 type-body-sm text-muted-foreground" aria-live="polite">
                  {!dirty
                    ? choice === null
                      ? "Tape keeps every recording until you delete it."
                      : choice !== undefined && `Recordings older than ${retentionLabel(choice)} go to the Trash, checked daily.`
                    : choice === null
                      ? "Saving keeps every recording until you delete it."
                      : moving
                        ? `Saving moves ${plural(moving, "recording")} older than ${retentionLabel(choice!)} to the Trash now.`
                        : `Saving moves no recordings now.`}
                </p>
                <Button disabled={!dirty || saving} onClick={save}>
                  Save
                </Button>
              </div>
            </>
          ) : (
            !error && (
              // Shown only when the daemon is slow to answer (a local one answers before this fades in).
              <p
                data-testid="settings-loading"
                className="animate-in fill-mode-backwards fade-in delay-500 type-body-sm text-muted-foreground"
              >
                Loading…
              </p>
            )
          )}
        </section>
        {/* Below the retention section, which grows once its data is in: these wait for the same answers (and the
            server's), so they arrive with it rather than being pushed down by it. */}
        {(error || (settings && list && !server.isPending)) && (
          <>
            {!error && <ServerSettings />}
            {canSetCaptureHotkey() && <ScreenshotShortcut />}
            <SetupSection />
          </>
        )}
      </main>
    </>
  );
}

/** The way back to the setup steps from inside the window, for anyone who left setup before finishing it. */
function SetupSection() {
  return (
    <section data-testid="settings-setup" className="flex flex-col gap-3 rounded-lg border bg-card p-5">
      <h2 className="type-heading">Setup</h2>
      <p className="type-body-sm text-muted-foreground">
        The transcription model, macOS permissions, the browser extension and agents: the setup steps, with what is still missing and how to
        fix it.
      </p>
      <div>
        <Button variant="outline" onClick={() => navigate("/doctor")}>
          Open Doctor
        </Button>
      </div>
    </section>
  );
}

/** The global shortcut that takes a screenshot. The Tape app holds it, so the section shows only in its window. */
function ScreenshotShortcut() {
  const { data: hotkey } = useCaptureHotkey();
  const change = useChangeCaptureHotkey();
  const recording = change.isPending && change.variables === "record";
  const act = (action: "record" | "reset") =>
    change.mutate(action, {
      onSuccess: (next) => next && toast.success(`Screenshot shortcut: ${next.display}`),
      // WebKit puts the app's refusal in the message of the rejection.
      onError: (err) => toast.error(err.message || "The shortcut was not changed"),
    });
  return (
    <section data-testid="settings-screenshots" className="flex flex-col gap-3 rounded-lg border bg-card p-5">
      <h2 className="type-heading">Screenshots</h2>
      <p className="type-body-sm text-muted-foreground">
        The shortcut starts a screenshot of an area from any app; Space switches to picking a window. The Tape menu also takes a window or
        the full screen. A screenshot is stored like a recording, with the browser tab's recent errors, and follows the retention above.
      </p>
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <span className="type-body-sm">Shortcut</span>
        {/* The shortcut keeps its place while the app answers, so the buttons do not shift. */}
        {/* oxlint-disable-next-line shadcn/no-restyle -- also shows "Type a shortcut…" while recording one, so it is wider and in body text */}
        <Kbd data-testid="capture-hotkey" className="h-6 min-w-24 px-2 type-body-sm">
          {recording ? "Type a shortcut…" : (hotkey?.display ?? "")}
        </Kbd>
        {hotkey && !hotkey.registered && !recording && (
          <span className="type-body-sm text-destructive">macOS refused it; pick another.</span>
        )}
        <span className="flex-1" />
        <Button variant="outline" disabled={change.isPending} onClick={() => act("record")}>
          {recording ? "Esc to cancel" : "Change…"}
        </Button>
        <Button variant="ghost" disabled={change.isPending || !hotkey || hotkey.isDefault} onClick={() => act("reset")}>
          Reset
        </Button>
      </div>
    </section>
  );
}

/**
 * On a library from before retention: what will go to the Trash and when, before anything does.
 * Shown in the library until it is dismissed, a retention is chosen, or cleanup has started.
 */
export function RetentionNotice() {
  const { data: settings } = useSettings();
  const save = useSaveSettings();
  if (!settings?.notice) return null;
  const { at, count: n } = settings.notice;
  return (
    <Alert data-testid="retention-notice" className="mt-4">
      <AlertTitle>Tape now clears recordings after {retentionLabel(settings.retentionDays)}</AlertTitle>
      <AlertDescription>
        {n
          ? `${plural(n, "recording")} will be moved to the Trash on ${day(at)}.`
          : `Recordings older than that will go to the Trash from ${day(at)}.`}{" "}
        <Link href="/settings" className="font-medium text-foreground underline underline-offset-4">
          Change this in Settings
        </Link>
      </AlertDescription>
      <AlertAction>
        <Button
          variant="ghost"
          size="xs"
          disabled={save.isPending}
          onClick={() => save.mutate({ dismissNotice: true }, { onError: (err) => toast.error(err.message) })}
        >
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  );
}
