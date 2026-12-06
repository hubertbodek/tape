import { useCallback, useEffect, useState } from "react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { api, useRecordingStream, useRemovedStream, type Recording, type RetentionDays, type TapeSettings } from "../api.ts";
import { count, day } from "../format.ts";
import { Header } from "../Header.tsx";
import { Link, navigate } from "../router.tsx";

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

export const retentionLabel = (days: RetentionDays): string => CHOICES.find((c) => c.days === days)?.label ?? `${days} days`;

const plural = (n: number, one: string) => `${count(n)} ${one}${n === 1 ? "" : "s"}`;

/** The daemon's rule (core/retention.ts): older than the limit, counted from creation, and not recording or processing. */
function pastLimit(list: Recording[], days: RetentionDays, at = Date.now()): number {
  if (days === null) return 0;
  const cutoff = at - days * DAY_MS;
  return list.filter((r) => r.status !== "recording" && r.status !== "processing" && Date.parse(r.createdAt) < cutoff).length;
}

export function Settings() {
  const [settings, setSettings] = useState<TapeSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [list, setList] = useState<Recording[] | null>(null);
  const [draft, setDraft] = useState<RetentionDays | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    document.title = "Settings · Tape";
    api.settings().then(setSettings, (err: Error) => setError(err.message));
  }, []);
  const loadList = useCallback(() => {
    api.recordings().then(setList, () => {});
  }, []);
  useEffect(loadList, [loadList]);
  useRecordingStream(loadList);
  useRemovedStream(loadList);

  const saved = settings?.retentionDays;
  const choice = draft === undefined ? saved : draft;
  const dirty = settings !== null && choice !== saved;
  const moving = list && choice !== undefined ? pastLimit(list, choice) : 0;

  async function save() {
    if (choice === undefined) return;
    setSaving(true);
    try {
      setSettings(await api.saveSettings({ retentionDays: choice }));
      setDraft(undefined);
      toast.success(
        moving && choice !== null ? `Saved. ${plural(moving, "recording")} ${moving === 1 ? "goes" : "go"} to the Trash.` : "Saved",
      );
    } catch (err) {
      toast.error(`Could not save: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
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
            <AlertDescription>Cannot reach the Tape daemon: {error}</AlertDescription>
          </Alert>
        )}

        <section data-testid="settings-retention" className="flex flex-col gap-3 border bg-card p-5">
          <h2 className="type-heading">Data retention</h2>
          <p className="type-body-sm text-muted-foreground">
            Recordings hold video, your voice and the browser's network and console. Tape moves those older than this to the Trash, the way
            Delete does, so you can still put one back from there. A recording that is recording or processing is never moved.
          </p>
          {settings ? (
            <fieldset className="flex flex-col gap-1" disabled={saving}>
              <legend className="sr-only">Keep recordings for</legend>
              {CHOICES.map((c) => (
                <label
                  key={String(c.days)}
                  data-retention={c.days ?? "never"}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 border px-3 py-2 type-body-sm",
                    choice === c.days ? "border-foreground/40 bg-muted" : "border-transparent hover:bg-muted/60",
                  )}
                >
                  <input
                    type="radio"
                    name="retention"
                    className="accent-foreground"
                    checked={choice === c.days}
                    onChange={() => setDraft(c.days)}
                  />
                  <span className="flex-1">
                    {c.label}
                    {c.days === DEFAULT_DAYS && <span className="text-muted-foreground"> (default)</span>}
                  </span>
                  {list && c.days !== null && (
                    <span className="text-muted-foreground">
                      {pastLimit(list, c.days) ? `${count(pastLimit(list, c.days))} older than this` : ""}
                    </span>
                  )}
                </label>
              ))}
            </fieldset>
          ) : (
            <div className="flex flex-col gap-2">
              {CHOICES.map((c) => (
                <Skeleton key={String(c.days)} className="h-9" />
              ))}
            </div>
          )}
          {settings?.retentionStartsAt && !dirty && (
            <p data-testid="retention-starts" className="type-body-sm text-muted-foreground">
              This library is older than the setting, so nothing is moved before {day(settings.retentionStartsAt)}
              {list && saved !== undefined && pastLimit(list, saved, Date.parse(settings.retentionStartsAt))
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
        </section>
      </main>
    </>
  );
}

/**
 * On a library from before retention: what will go to the Trash and when, before anything does.
 * Shown in the library until it is dismissed, a retention is chosen, or cleanup has started.
 */
export function RetentionNotice() {
  const [settings, setSettings] = useState<TapeSettings | null>(null);
  const load = useCallback(() => {
    api.settings().then(setSettings, () => {});
  }, []);
  useEffect(load, [load]);
  useRemovedStream(load);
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
          onClick={() => api.saveSettings({ dismissNotice: true }).then(setSettings, (err: Error) => toast.error(err.message))}
        >
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  );
}
