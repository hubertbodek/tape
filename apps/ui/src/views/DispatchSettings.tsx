// Settings → Quick dispatch (#90): the app's panel after a recording stops, and the local agents it sends the
// recording to. The rules for a command live in the daemon (core/dispatch.ts); this section checks with the same
// code before it saves, and the daemon checks again.
import { DISPATCH_PRESETS, MAX_TARGETS, PLACEHOLDERS, validateTargets } from "@tape/daemon/dispatch";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { toast } from "@/components/ui/toast";
import type { DispatchTarget, PostStopHud, TapeSettings } from "../api.ts";
import { useSaveSettings } from "../queries.ts";

type TargetDraft = Omit<DispatchTarget, "id"> & { id?: string };

const HUD_OFF: PostStopHud = { enabled: false, focusOnStop: false };

/** The first problem the daemon would refuse the list for, or null. */
function problemWith(targets: TargetDraft[]): string | null {
  try {
    validateTargets(targets);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

export function DispatchSettings({ settings }: { settings: TapeSettings }) {
  const save = useSaveSettings();
  const [draft, setDraft] = useState<TargetDraft[] | null>(null);
  // The switches show a click at once; the daemon's answer replaces the draft, and an error puts the saved value back.
  const [hudDraft, setHudDraft] = useState<Partial<PostStopHud> | null>(null);
  const hud: PostStopHud = { ...HUD_OFF, ...settings.postStopHud, ...hudDraft };
  const targets: TargetDraft[] = draft ?? settings.dispatch?.targets ?? [];
  const dirty = draft !== null;
  const problem = dirty ? problemWith(targets) : null;

  function edit(index: number, change: Partial<TargetDraft>) {
    setDraft(targets.map((t, i) => (i === index ? { ...t, ...change } : t)));
  }

  function setHud(change: Partial<PostStopHud>) {
    setHudDraft((d) => ({ ...d, ...change }));
    save.mutate(
      { postStopHud: change },
      {
        onError: (err) => toast.error(`Could not save: ${err.message}`),
        onSettled: () => setHudDraft(null),
      },
    );
  }

  async function saveTargets() {
    try {
      await save.mutateAsync({ dispatch: { targets: targets.map((t) => ({ ...t, cwd: t.cwd?.trim() || undefined })) } });
      setDraft(null);
      toast.success("Saved");
    } catch (err) {
      toast.error(`Could not save: ${(err as Error).message}`);
    }
  }

  return (
    <section data-testid="settings-dispatch" className="flex flex-col gap-3 border bg-card p-5">
      <h2 className="type-heading">Quick dispatch</h2>
      <p className="type-body-sm text-muted-foreground">
        After a recording stops, Tape can show a small panel under the menu bar for a few seconds. The ref is on the clipboard either way.
        In the panel, <Kbd>⏎</Kbd> copies it again, <Kbd>O</Kbd> opens it, <Kbd>⌫</Kbd> discards it, and <Kbd>1</Kbd> <Kbd>2</Kbd>… send it
        to the agents below, with a short note if you type one. Ignore the panel and it goes away.
      </p>

      <fieldset className="flex flex-col gap-2" disabled={save.isPending}>
        <legend className="sr-only">Post-stop panel</legend>
        <label className="flex cursor-pointer items-start gap-3 type-body-sm">
          <input
            type="checkbox"
            className="mt-0.5 accent-foreground"
            checked={hud.enabled}
            onChange={(e) => setHud({ enabled: e.currentTarget.checked })}
          />
          <span>Show the quick-dispatch panel when a recording stops</span>
        </label>
        <label className="flex cursor-pointer items-start gap-3 type-body-sm">
          <input
            type="checkbox"
            className="mt-0.5 accent-foreground"
            checked={hud.focusOnStop}
            disabled={!hud.enabled}
            onChange={(e) => setHud({ focusOnStop: e.currentTarget.checked })}
          />
          <span>
            Take the keyboard when it appears
            <span className="block text-muted-foreground">
              Off: the panel never takes the keyboard from the app you are in; click it first to use its keys.
            </span>
          </span>
        </label>
      </fieldset>

      <div className="flex flex-col gap-2 border-t pt-4">
        <h3 className="type-body-sm font-medium">Agents</h3>
        {targets.length === 0 && (
          <p data-testid="dispatch-empty" className="type-body-sm text-muted-foreground">
            No agents yet. Add one to send a recording to it from the panel.
          </p>
        )}
        <ol className="flex flex-col gap-3">
          {targets.map((t, i) => (
            <li key={t.id ?? `new-${i}`} data-testid="dispatch-target" className="flex gap-3">
              <Kbd className="mt-1.5" aria-label={`Key ${i + 1}`}>
                {i + 1}
              </Kbd>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Input
                  aria-label={`Name of agent ${i + 1}`}
                  value={t.name}
                  maxLength={60}
                  onChange={(e) => edit(i, { name: e.currentTarget.value })}
                />
                <Input
                  aria-label={`Command of agent ${i + 1}`}
                  className="font-mono"
                  spellCheck={false}
                  value={t.command}
                  onChange={(e) => edit(i, { command: e.currentTarget.value })}
                />
                <Input
                  aria-label={`Working directory of agent ${i + 1}`}
                  className="font-mono"
                  spellCheck={false}
                  placeholder="~/Developer/your-app (default: your home folder)"
                  value={t.cwd ?? ""}
                  onChange={(e) => edit(i, { cwd: e.currentTarget.value })}
                />
              </div>
              <Button
                variant="ghost"
                size="xs"
                aria-label={`Remove agent ${i + 1}`}
                onClick={() => setDraft(targets.filter((_, j) => j !== i))}
              >
                Remove
              </Button>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap gap-2">
          {DISPATCH_PRESETS.map((p) => (
            <Button
              key={p.name}
              variant="outline"
              size="xs"
              title={p.hint}
              disabled={targets.length >= MAX_TARGETS}
              onClick={() => setDraft([...targets, { name: p.name, command: p.command }])}
            >
              Add {p.name}
            </Button>
          ))}
        </div>
        <details className="type-body-sm text-muted-foreground">
          <summary className="cursor-pointer">What a command can use</summary>
          <p className="mt-2">
            Tape splits the command into arguments the way a shell would, then runs it without a shell: pipes, <code>&amp;&amp;</code> and{" "}
            <code>$VARS</code> do not work, so put several steps in a script. Each placeholder fills in inside its own argument, so nothing
            in a recording or a note can add one. Output goes to a log in Tape's folder, under <code>dispatch/</code>.
          </p>
          <ul className="mt-2 flex flex-col gap-1">
            {Object.entries(PLACEHOLDERS).map(([name, what]) => (
              <li key={name}>
                <code>{`{{${name}}}`}</code> {what}
              </li>
            ))}
            <li>
              Add <code>|uri</code> to encode one for a link, as in <code>{'open "myapp://new?prompt={{note|uri}}"'}</code>.
            </li>
          </ul>
        </details>
        <div className="flex items-center gap-3 border-t pt-4">
          <p data-testid="dispatch-problem" className="flex-1 type-body-sm text-destructive" aria-live="polite">
            {problem}
          </p>
          {dirty && (
            <Button variant="ghost" disabled={save.isPending} onClick={() => setDraft(null)}>
              Cancel
            </Button>
          )}
          <Button disabled={!dirty || !!problem || save.isPending} onClick={saveTargets}>
            Save agents
          </Button>
        </div>
      </div>
    </section>
  );
}
