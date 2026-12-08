// Settings → Dictation (#98): the shortcut, how it listens, pasting, the local cleanup and the vocabulary. Every
// choice saves at once (none of them deletes anything); the vocabulary saves with its own button.
import {
  DICTATION_PRESETS,
  formatHotkey,
  hotkeyKeys,
  hotkeyProblem,
  isPreset,
  keyLabel,
  MODIFIER_SYMBOLS,
  type Modifier,
} from "@tape/daemon/hotkey";
import { useQuery } from "@tanstack/react-query";
import { useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import type { DictationPatch, DictationSettings, TitleStatus } from "../api.ts";
import { canDictate, native } from "../native.ts";
import { useDictation, useSaveDictation, useTitles } from "../queries.ts";

/** The modifiers a key event holds, in macOS's order. */
function heldModifiers(e: KeyboardEvent): Modifier[] {
  const held: Modifier[] = [];
  if (e.ctrlKey) held.push("ctrl");
  if (e.altKey) held.push("opt");
  if (e.shiftKey) held.push("shift");
  if (e.metaKey) held.push("cmd");
  return held;
}

/**
 * The custom shortcut: shows the one saved, and records a new one from the keys pressed while it listens. The daemon's
 * rules (hotkeyProblem) say which ones Tape takes; the key's place on the keyboard (event.code) is what is saved.
 */
function CustomShortcut({
  hotkey,
  disabled,
  listening,
  setListening,
  onSave,
}: {
  hotkey: DictationSettings["hotkey"];
  disabled: boolean;
  /** Owned by the section, so the presets look unchosen while a new shortcut is being recorded. */
  listening: boolean;
  setListening: (listening: boolean) => void;
  onSave: (hotkey: string) => void;
}) {
  const [held, setHeld] = useState<Modifier[]>([]);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const custom = !isPreset(hotkey);

  function stop() {
    setListening(false);
    setHeld([]);
  }

  function keyDown(e: KeyboardEvent) {
    if (e.key === "Tab" && heldModifiers(e).length === 0) return stop(); // let focus move on
    e.preventDefault();
    const modifiers = heldModifiers(e);
    if (e.code === "Escape" && modifiers.length === 0) {
      setProblem(undefined);
      return stop();
    }
    if (keyLabel(e.code) === undefined) {
      // A modifier on its own (or a key Tape cannot use): show what is held so far.
      setHeld(modifiers);
      if (!["Control", "Alt", "Shift", "Meta"].includes(e.key)) setProblem(`Tape cannot use ${e.key === " " ? "that key" : e.key}`);
      return;
    }
    const next = formatHotkey({ modifiers, code: e.code });
    const why = hotkeyProblem(next);
    setProblem(why);
    if (why) return setHeld([]);
    stop();
    onSave(next);
  }

  return (
    <div className="flex flex-col gap-1">
      <div
        data-hotkey="custom"
        className={cn(
          "flex items-center gap-2 border px-3 py-2 type-body-sm",
          custom || listening ? "border-foreground/40 bg-muted" : "border-transparent",
        )}
      >
        <input
          type="radio"
          name="dictation-hotkey"
          className="accent-foreground"
          checked={custom || listening}
          disabled={disabled}
          onChange={() => setListening(true)}
          aria-label="Custom shortcut"
        />
        {listening ? (
          <button
            type="button"
            autoFocus
            data-testid="dictation-hotkey-recorder"
            className="flex min-w-40 items-center gap-1 border border-dashed border-foreground/40 bg-background px-2 py-0.5 text-left outline-none"
            onKeyDown={keyDown}
            onKeyUp={(e) => setHeld(heldModifiers(e))}
            onBlur={stop}
          >
            {held.length > 0 ? (
              held.map((m) => <Kbd key={m}>{MODIFIER_SYMBOLS[m]}</Kbd>)
            ) : (
              <span className="text-muted-foreground">Press the keys… Esc cancels</span>
            )}
          </button>
        ) : (
          <>
            {custom ? (
              <span className="flex gap-1" data-testid="dictation-hotkey-custom">
                {hotkeyKeys(hotkey).map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </span>
            ) : (
              <span>Custom…</span>
            )}
            {custom && (
              <Button variant="ghost" size="xs" className="-my-1" disabled={disabled} onClick={() => setListening(true)}>
                Change…
              </Button>
            )}
          </>
        )}
      </div>
      {problem && (
        <p data-testid="dictation-hotkey-problem" role="alert" className="type-body-sm text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}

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
  const [recording, setRecording] = useState(false);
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
            <div className="flex flex-wrap items-start gap-2">
              {DICTATION_PRESETS.map((id) => (
                <label
                  key={id}
                  data-hotkey={id}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 border px-3 py-2 type-body-sm",
                    settings.hotkey === id && !recording ? "border-foreground/40 bg-muted" : "border-transparent hover:bg-muted/60",
                  )}
                >
                  <input
                    type="radio"
                    name="dictation-hotkey"
                    className="accent-foreground"
                    checked={settings.hotkey === id && !recording}
                    onChange={() => change({ hotkey: id })}
                    aria-label={hotkeyKeys(id).join(" ")}
                  />
                  <span className="flex gap-1">
                    {hotkeyKeys(id).map((k) => (
                      <Kbd key={k}>{k}</Kbd>
                    ))}
                  </span>
                </label>
              ))}
              <CustomShortcut
                hotkey={settings.hotkey}
                disabled={!settings.enabled || save.isPending}
                listening={recording}
                setListening={setRecording}
                onSave={(hotkey) => change({ hotkey }, "Shortcut saved")}
              />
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
