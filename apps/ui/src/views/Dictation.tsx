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
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldContent, FieldDescription, FieldLabel, FieldLegend, FieldSet, FieldTitle } from "@/components/ui/field";
import { Kbd } from "@/components/ui/kbd";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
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
  /** Owned by the section, so the presets look unchosen while a new shortcut is being recorded. Choosing the radio starts it. */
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
      {/* Not a label: it holds its own buttons. Styled like the FieldLabel rows above it. */}
      <div
        data-hotkey="custom"
        className="flex items-center gap-2 rounded-md border p-2 type-body-sm has-data-checked:border-primary/30 has-data-checked:bg-primary/5 dark:has-data-checked:border-primary/20 dark:has-data-checked:bg-primary/10"
      >
        <RadioGroupItem value="custom" aria-label="Custom shortcut" />
        {listening ? (
          <Button
            variant="outline"
            size="sm"
            autoFocus
            data-testid="dictation-hotkey-recorder"
            className="min-w-40 justify-start"
            onKeyDown={keyDown}
            onKeyUp={(e) => setHeld(heldModifiers(e))}
            onBlur={stop}
          >
            {held.length > 0 ? (
              held.map((m) => <Kbd key={m}>{MODIFIER_SYMBOLS[m]}</Kbd>)
            ) : (
              <span className="text-muted-foreground">Press the keys… Esc cancels</span>
            )}
          </Button>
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
          <Field orientation="horizontal">
            <Checkbox
              id="dictation-enabled"
              name="dictation-enabled"
              checked={settings.enabled}
              disabled={save.isPending}
              onCheckedChange={(checked) => change({ enabled: checked === true })}
            />
            <FieldLabel htmlFor="dictation-enabled">Dictate with a shortcut</FieldLabel>
          </Field>

          <FieldSet disabled={!settings.enabled || save.isPending}>
            <FieldLegend>Shortcut</FieldLegend>
            <RadioGroup
              aria-label="Shortcut"
              value={recording || !isPreset(settings.hotkey) ? "custom" : settings.hotkey}
              onValueChange={(v) => {
                if (v === "custom") setRecording(true);
                else if (v && isPreset(v)) change({ hotkey: v });
              }}
            >
              {DICTATION_PRESETS.map((id) => (
                <FieldLabel key={id} data-hotkey={id}>
                  <Field orientation="horizontal">
                    <RadioGroupItem value={id} aria-label={hotkeyKeys(id).join(" ")} />
                    <span className="flex gap-1">
                      {hotkeyKeys(id).map((k) => (
                        <Kbd key={k}>{k}</Kbd>
                      ))}
                    </span>
                  </Field>
                </FieldLabel>
              ))}
              <CustomShortcut
                hotkey={settings.hotkey}
                disabled={!settings.enabled || save.isPending}
                listening={recording}
                setListening={setRecording}
                onSave={(hotkey) => change({ hotkey }, "Shortcut saved")}
              />
            </RadioGroup>
          </FieldSet>

          <FieldSet disabled={!settings.enabled || save.isPending}>
            <FieldLegend>Listening</FieldLegend>
            <RadioGroup
              aria-label="Listening"
              value={settings.mode}
              onValueChange={(v) => {
                const mode = MODES.find((m) => m.id === v)?.id;
                if (mode) change({ mode });
              }}
            >
              {MODES.map((m) => (
                <FieldLabel key={m.id} data-mode={m.id}>
                  <Field orientation="horizontal">
                    <RadioGroupItem value={m.id} />
                    <FieldContent>
                      <FieldTitle>{m.label}</FieldTitle>
                      <FieldDescription>{m.detail}</FieldDescription>
                    </FieldContent>
                  </Field>
                </FieldLabel>
              ))}
            </RadioGroup>
            <p className="type-body-sm text-muted-foreground">Esc cancels a dictation, while listening or transcribing.</p>
          </FieldSet>

          <div className="flex flex-col gap-1">
            <Field orientation="horizontal">
              <Checkbox
                id="dictation-paste"
                name="dictation-paste"
                checked={settings.autoPaste}
                disabled={save.isPending}
                onCheckedChange={(checked) => change({ autoPaste: checked === true })}
              />
              <FieldLabel htmlFor="dictation-paste">Paste into the app in front</FieldLabel>
            </Field>
            <div
              data-testid="dictation-accessibility"
              className="flex flex-wrap items-center gap-3 pl-6 type-body-sm text-muted-foreground"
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
            <Field orientation="horizontal">
              <Checkbox
                id="dictation-polish"
                name="dictation-polish"
                checked={settings.polish}
                disabled={save.isPending}
                onCheckedChange={(checked) => change({ polish: checked === true })}
              />
              <FieldLabel htmlFor="dictation-polish">Clean up the text with the local AI model</FieldLabel>
            </Field>
            <p data-testid="dictation-polish" className="pl-6 type-body-sm text-muted-foreground">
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
              className="min-h-24"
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
