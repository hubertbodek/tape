# Dictation

## Sub-features

- Push-to-talk in any app (`apps/macos/Sources/Tape/Dictation.swift`): a Carbon hotkey (⌃⌥Space by default, or ⌃⌥D, ⌃⇧Space, or a **custom** one recorded in Settings) with **hold** (a tap under 0.3 s keeps listening until the next press) or **toggle**; Esc cancels while listening or transcribing. A pill at the bottom of the screen under the pointer fades in with a breathing red dot and a waveform of the level, then shows three working dots and "Transcribing" (`DictationHUD.swift`).
- Custom shortcut: Settings records the keys pressed as `ctrl+opt+shift+cmd+<KeyboardEvent.code>` (the modifiers it has, in that order). `apps/daemon/src/core/hotkey.ts` holds the rules both the viewer and the daemon apply: a key besides the modifiers (letters, digits, Space, F1–F20, punctuation, arrows, Return, Tab; never Esc), at least ⌃, ⌥ or ⌘ unless it is an F-key, not ⌘ alone (an app shortcut), not ⌃⌥⌘R (recording). One that matches a preset is saved as the preset. The app maps the code to a Carbon key code (`DictationShortcut.parse`). The app refuses to dictate during a screen recording, and to start a recording while dictating.
- Audio: microphone only, through `AVAudioEngine` to a 16 kHz mono WAV in the app's temp folder (`DictationAudio.swift`). Never ScreenCaptureKit, never a library recording. The app deletes its WAV after reading it; the daemon writes the posted audio to a `tape-dictate-*` temp folder and removes it as soon as Whisper is done.
- Daemon (`apps/daemon/src/core/dictation.ts`, routes in `server.ts`): `POST /api/dictate` takes the raw WAV (`audio/wav`, at most 32 MB → 413), refuses any `Origin` (403, so no page or extension can post), a non-WAV (400), and a running recording (409). It answers `DictationResult` `{ text, raw, polished, engine, autoPaste, ms }`. `POST /api/dictation/warm` (also no `Origin`) starts the engine when the key goes down. `GET`/`PUT /api/dictation` read and patch `settings.json` → `dictation` (`enabled`, `hotkey`, `mode`, `autoPaste`, `polish`, `vocabulary`); `/api/stream` sends `event: dictation`.
- Engine: `whisper-server` (bundled next to whisper-cli) on a unix socket with a random request path keeps the model loaded between dictations and unloads it after 5 minutes idle (`TAPE_DICTATION_IDLE_MS`). A `/bin/sh` watchdog kills it when the daemon dies. Without it, or after two failed starts, every dictation runs `whisper-cli` (`TAPE_WHISPER_SERVER=off` forces that).
- Vocabulary: the terms go to Whisper as its prompt ("Kubrix, GitHub."), capped at 600 characters.
- Cleanup (off by default): Apple's on-device model (`Tape --polish-dictation`), else the Ollama model that titles recordings, else rules that strip "um", "uh", "yyy", "eee". A model reply that answers, rewrites, translates or drops the speaker's words (outside a self-correction) is refused and the rules run instead (`sanitizePolish`).
- Delivery: with **Paste into the app in front** on and Accessibility granted, the app saves the clipboard (every item and type), puts the text on it, presses ⌘V and restores the clipboard 1 s later if nothing else changed it. Without Accessibility the text is copied and the pill says so. **Copy Last Dictation** in the menu.

## How to get to it (user POV)

1. Hold ⌃⌥Space in any text field, speak, let go. The text appears where the cursor is (or is on the clipboard).
2. **Settings…** → **Dictation**: the switch, the shortcut, Hold to talk / Press to start and stop, Paste into the app in front (with **Allow…** for Accessibility in the Tape window), Clean up the text with the local AI model, Vocabulary + **Save vocabulary**.
3. The menu bar menu shows "Dictation: hold ⌃⌥Space", or what stops it (microphone, a running recording).

## Driving it with journey.ts

`journey.ts` section 14d, against the run's daemon (whisper-server is used when the media tools have it). A `say` voice stands in for the microphone: "Um, please ask Kubrix to review the pull request for Tape on GitHub." as a 16 kHz WAV posted with no `Origin`, as the app does. It checks the defaults, 403/400, the vocabulary in `settings.json`, a custom shortcut saved (and ⇧K, ⌘C refused with the reason), a control take without the vocabulary ("Kubrick's") and two back-to-back takes with it ("Kubrix") on the same loaded server, no `tape-dictate-*` left in the temp folder, an unchanged library, a cleanup take (Apple, Ollama or the rules) that keeps the words, the Settings section (`evidence/ui/settings-dictation.png`), and, after shutdown, that the whisper-server it started is gone. Evidence: `evidence/dictation/takes.json`, `evidence/dictation/polished.json`.

| Target                     | Selector                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Dictation section          | `getByTestId("settings-dictation")`                                                                                             |
| A shortcut                 | `[data-hotkey='ctrl-opt-space' \| 'ctrl-opt-d' \| 'ctrl-shift-space' \| 'custom']`; radios named "⌃ ⌥ Space", "Custom shortcut" |
| Custom shortcut recorder   | `getByTestId("dictation-hotkey-recorder")` (focused while listening), `dictation-hotkey-custom`, `dictation-hotkey-problem`     |
| A mode                     | `[data-mode='hold' \| 'toggle']`                                                                                                |
| Accessibility / paste line | `getByTestId("dictation-accessibility")`                                                                                        |
| Cleanup line               | `getByTestId("dictation-polish")`                                                                                               |
| Engine line                | `getByTestId("dictation-engine")`                                                                                               |
| Vocabulary                 | `getByLabel("Vocabulary")`, `getByRole("button", { name: "Save vocabulary" })`                                                  |

Single calls: `curl -s "http://127.0.0.1:$TAPE_PORT/api/dictation"`, `curl -s -X POST -H 'content-type: audio/wav' --data-binary @take.wav "http://127.0.0.1:$TAPE_PORT/api/dictate"`.

The Settings UI is also covered by `e2e/daemon/dictation.e2e.ts` (choices saved, a custom shortcut recorded from ⌃⌥K, ⇧K refused and Esc keeping the one before, vocabulary one per line, the browser's Accessibility text).

## Gotchas

- Whisper treats the vocabulary as a hint. It still writes "tape" for Tape, so prove the vocabulary on a word it misspells without one, with a control take.
- A small Ollama model at temperature 0 is not deterministic across loads: the same text once came back as "Kubrix to review…" (the request read as meant for it). Check that the words survive, not only that "um" went.
- A unix socket path must stay under 104 bytes; a long `TMPDIR` falls back to `/tmp/tape-ws-*`.
- The pill renders outside the app with `ImageRenderer` (compile `DictationHUD.swift` with a small `main.swift` that sets each `DictationPhase`); `ProgressView` does not render there, which is one reason the pill draws its own dots.
- The hotkey, the pill on screen, the microphone prompt, Accessibility and the paste into Chrome, T3 Code, Cursor, Terminal and Slack (with the clipboard put back) live in Tape.app: human steps.
- `e2e/library.ts` starts its daemons with `TAPE_WHISPER_SERVER=off`, so the e2e suites never start a whisper-server.
