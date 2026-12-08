// Settings → Dictation (#98): the shortcut, how it listens, pasting, the local cleanup and the vocabulary. Every
// choice saves at once (none of them deletes anything); the vocabulary saves with its own button.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import type { DictationPatch, DictationSettings, TitleStatus } from "../api.ts";
import { canDictate, native } from "../native.ts";
import { useDictation, useSaveDictation, useTitles } from "../queries.ts";

const SHORTCUTS: { id: DictationSettings["hotkey"]; keys: string[] }[] = [
  { id: "ctrl-opt-space", keys: ["⌃", "⌥", "Space"] },
  { id: "ctrl-opt-d", keys: ["⌃", "⌥", "D"] },
  { id: "ctrl-shift-space", keys: ["⌃", "⇧", "Space"] },
];

const MODES: { id: DictationSettings["mode"]; label: string; detail: string }[] = [
  { id: "hold", label: "Hold to talk", detail: "Speak while you hold it. A quick tap keeps listening until you press it again." },
  { id: "toggle", label: "Press to start and stop", detail: "Press once to start, again to finish." },
];

/** Terms as the textarea shows them, one per line. */
const asText = (terms: string[]) => terms.join("\n");
const asTerms = (text: string) =>
  text
    .split(/[\n,]/)
    .map((t) => t.trim())
    .filter(Boolean);

function polishEngine(titles: TitleStatus | undefined): string {
  if (titles?.active === "apple") return "Uses Apple's on-device model.";
  if (titles?.active === "ollama" && titles.model) return `Uses ${titles.model} in Ollama, on this Mac.`;
  return "No local model is set up (Library → Local AI titles), so only hesitations like “um” and “yyy” are removed.";
}

/** Accessibility, asked from the Tape window (the only place that can tell). Refetched when the window regains focus, as after System Settings. */
function useAccessibility() {
  return useQuery({
    queryKey: ["native", "accessibility"],
    queryFn: async () => (await native.accessibility())?.accessibility ?? null,
    enabled: canDictate(),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}

export function DictationSection() {
  const { data: status, error } = useDictation();
  const save = useSaveDictation();
  const titles = useTitles({ enabled: !!status?.settings.polish });
  const accessibility = useAccessibility();
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const settings = status?.settings;
  const vocabulary = draft ?? (settings ? asText(settings.vocabulary) : "");
  const vocabularyDirty = settings !== undefined && draft !== undefined && asText(asTerms(draft)) !== asText(settings.vocabulary);

  function change(patch: DictationPatch, saved?: string) {
    save.mutate(patch, {
      onSuccess: () => {
        // The app registers the new shortcut and mode now, instead of when its menu next opens.
        native.dictationChanged();
        if (saved) toast.success(saved);
      },
      onError: (err) => toast.error(`Could not save: ${err.message}`),
    });
  }

  async function allowAccessibility() {
    await native.requestAccessibility();
    void accessibility.refetch();
  }

  return (
    <section data-testid="settings-dictation" className="flex flex-col gap-4 border bg-card p-5">
      <div className="flex flex-col gap-1">
        <h2 className="type-heading">Dictation</h2>
        <p className="type-body-sm text-muted-foreground">
          Speak into any app with a shortcut: Tape transcribes on this Mac with the same Whisper model as your recordings. The audio is
          recorded only while you dictate and deleted as soon as it is transcribed. Dictations never appear in the library.
        </p>
      </div>
      {error && <p className="type-body-sm text-destructive">Cannot load dictation settings: {error.message}</p>}
      {settings ? (
        <>
          <label className="flex cursor-pointer items-center gap-3 type-body-sm">
            <input
              type="checkbox"
              name="dictation-enabled"
              className="accent-foreground"
              checked={settings.enabled}
              disabled={save.isPending}
              onChange={(e) => change({ enabled: e.target.checked })}
            />
            <span className="flex-1">Dictate with a shortcut</span>
          </label>

          <fieldset className="flex flex-col gap-1" disabled={!settings.enabled || save.isPending}>
            <legend className="mb-1 type-body-sm font-medium">Shortcut</legend>
            <div className="flex flex-wrap gap-2">
              {SHORTCUTS.map((s) => (
                <label
                  key={s.id}
                  data-hotkey={s.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 border px-3 py-2 type-body-sm",
                    settings.hotkey === s.id ? "border-foreground/40 bg-muted" : "border-transparent hover:bg-muted/60",
                  )}
                >
                  <input
                    type="radio"
                    name="dictation-hotkey"
                    className="accent-foreground"
                    checked={settings.hotkey === s.id}
                    onChange={() => change({ hotkey: s.id })}
                    aria-label={s.keys.join(" ")}
                  />
                  <span className="flex gap-1">
                    {s.keys.map((k) => (
                      <Kbd key={k}>{k}</Kbd>
                    ))}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="flex flex-col gap-1" disabled={!settings.enabled || save.isPending}>
            <legend className="mb-1 type-body-sm font-medium">Listening</legend>
            {MODES.map((m) => (
              <label
                key={m.id}
                data-mode={m.id}
                className={cn(
                  "flex cursor-pointer items-start gap-3 border px-3 py-2 type-body-sm",
                  settings.mode === m.id ? "border-foreground/40 bg-muted" : "border-transparent hover:bg-muted/60",
                )}
              >
                <input
                  type="radio"
                  name="dictation-mode"
                  className="mt-1 accent-foreground"
                  checked={settings.mode === m.id}
                  onChange={() => change({ mode: m.id })}
                />
                <span className="flex flex-col">
                  {m.label}
                  <span className="text-muted-foreground">{m.detail}</span>
                </span>
              </label>
            ))}
            <p className="type-body-sm text-muted-foreground">Esc cancels a dictation, while listening or transcribing.</p>
          </fieldset>

          <div className="flex flex-col gap-1">
            <label className="flex cursor-pointer items-center gap-3 type-body-sm">
              <input
                type="checkbox"
                name="dictation-paste"
                className="accent-foreground"
                checked={settings.autoPaste}
                disabled={save.isPending}
                onChange={(e) => change({ autoPaste: e.target.checked })}
              />
              <span className="flex-1">Paste into the app in front</span>
            </label>
            <div
              data-testid="dictation-accessibility"
              className="flex flex-wrap items-center gap-3 pl-7 type-body-sm text-muted-foreground"
            >
              {!settings.autoPaste ? (
                <span>Off: the text is copied, and you paste it with ⌘V.</span>
              ) : accessibility.data === "granted" ? (
                <span>Accessibility is allowed: Tape presses ⌘V for you and puts your clipboard back right after.</span>
              ) : (
                <>
                  <span className="flex-1">
                    Pasting needs Accessibility for Tape (System Settings → Privacy &amp; Security → Accessibility), so it can press ⌘V for
                    you. Until then the text is copied and you paste it. Tape asks for nothing else with it.
                  </span>
                  {canDictate() && accessibility.data === "denied" && (
                    <Button variant="outline" size="sm" onClick={allowAccessibility}>
                      Allow…
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="flex cursor-pointer items-center gap-3 type-body-sm">
              <input
                type="checkbox"
                name="dictation-polish"
                className="accent-foreground"
                checked={settings.polish}
                disabled={save.isPending}
                onChange={(e) => change({ polish: e.target.checked })}
              />
              <span className="flex-1">Clean up the text with the local AI model</span>
            </label>
            <p data-testid="dictation-polish" className="pl-7 type-body-sm text-muted-foreground">
              {settings.polish
                ? `Removes hesitations, keeps your corrections and fixes punctuation, on this Mac. ${titles.data ? polishEngine(titles.data) : ""}`
                : "Off: Whisper's text as it heard it, the fastest."}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <label htmlFor="dictation-vocabulary" className="type-body-sm font-medium">
              Vocabulary
            </label>
            <p className="type-body-sm text-muted-foreground">
              Names, repos and jargon Whisper should spell your way, one per line. They go to Whisper as its prompt.
            </p>
            <Textarea
              id="dictation-vocabulary"
              className="min-h-24 font-mono type-body-sm"
              placeholder={"Tape\nGitHub\nClaude Code"}
              value={vocabulary}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="flex items-center gap-3">
              <p data-testid="dictation-engine" className="flex-1 type-body-sm text-muted-foreground">
                {status.engine.kind === "server"
                  ? `Whisper stays loaded for ${status.engine.idleMinutes} minutes after a dictation, so the next one starts at once.`
                  : "whisper-server is not installed, so Whisper loads the model for every dictation (a second or two more)."}
              </p>
              <Button
                disabled={!vocabularyDirty || save.isPending}
                onClick={() => {
                  const submitted = draft;
                  save.mutate(
                    { vocabulary: asTerms(vocabulary) },
                    {
                      onSuccess: () => {
                        // Words typed while it saved stay in the box.
                        setDraft((d) => (d === submitted ? undefined : d));
                        toast.success("Saved");
                      },
                      onError: (err) => toast.error(`Could not save: ${err.message}`),
                    },
                  );
                }}
              >
                Save vocabulary
              </Button>
            </div>
          </div>
        </>
      ) : (
        !error && (
          <p
            data-testid="dictation-loading"
            className="animate-in fill-mode-backwards fade-in delay-500 type-body-sm text-muted-foreground"
          >
            Loading…
          </p>
        )
      )}
    </section>
  );
}
