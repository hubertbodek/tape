# Quick dispatch after stop (#90)

## Sub-features

- Settings → Quick dispatch turns the post-stop panel on (`postStopHud.enabled`) and, separately, lets it take the keyboard when it appears (`postStopHud.focusOnStop`, off by default). Both live in `<TAPE_HOME>/settings.json`.
- Up to 9 agents (`dispatch.targets`): a name, a command template and an optional working directory. Keys 1 to 9 in the panel pick them in order.
- A command is split into arguments like shell words and run **without a shell**. Placeholders (`{{ref}}`, `{{note}}`, `{{url}}`, `{{id}}`, `{{number}}`, `|uri` to encode) fill in inside one argument each. Shell syntax outside quotes, a placeholder as the program, unknown placeholders and relative working directories are refused (400) before anything is saved.
- `POST /api/recordings/<id>/dispatch {target, note}` starts the agent detached, with `TAPE_REF`, `TAPE_NOTE`, `TAPE_URL`, `TAPE_ID`, `TAPE_NUMBER` in its environment, and answers once it runs (or with the error when it is missing or exits non-zero at once). Output goes to `<TAPE_HOME>/dispatch/<time>-<id>-<target>.log`.
- Only Tape itself may change targets or run them: the viewer's own origin or a client without an Origin (the app). The extension's origin and other sites get 403.
- The panel (`PostStopHUD.swift`): non-activating `NSPanel`, top right of the screen under the pointer, gone after 5 s unless the pointer is over it, a note is being typed or a dispatch is on its way. ⏎ copies again and closes, O opens the viewer, ⌫ moves the recording to the Trash, 1… dispatch, N or Tab types a note (⌘1… dispatches from the note). The menu has **Quick Dispatch After Stop** to turn it on or off.

## How to get to it (user POV)

Menu bar → Settings… → Quick dispatch: tick "Show the quick-dispatch panel", Add Claude Code (or Codex, T3 Code, or Script), set the working directory, Save agents. Then record (⌃⌥⌘R) and stop: the ref is copied as before and the panel appears; click it and press 1.

## Driving it with journey.ts and e2e

- `journey.ts` step 9b drives Settings in Chromium (checkbox, Add Script, the three fields, Save agents), checks `settings.json`, sends `POST /api/recordings/<id>/dispatch` with a hostile note the way `Daemon.swift` does, and checks the argv the agent wrote (NUL-separated), that nothing in the note ran, the 403 for the extension's origin and the log. Evidence: `evidence/ui/settings-dispatch.png`, `evidence/recording/dispatch.log`.
- `e2e/daemon/dispatch.e2e.ts`: the Settings section in Chromium and WebKit (save, reload, refused commands).
- `apps/daemon/test/dispatch.test.ts`: splitting, filling, validation, running and the HTTP rules. `apps/macos/Tests/TapeTests/PostStopHUDTests.swift`: keys and dismissal.

## Gotchas

- The daemon resolves the program on PATH plus `~/.local/bin`, `~/.claude/local`, Homebrew, `~/.npm-global/bin` and `~/.bun/bin` (the app starts it with a short PATH). In an isolated run `~` is the run's fake `HOME`, so use full paths.
- The panel, its keyboard behaviour next to another app, and a real `claude -p` / `codex exec` launch are human steps: the app hard-codes :47823 (see SKILL.md → Human steps).
