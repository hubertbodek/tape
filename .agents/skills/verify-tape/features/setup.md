# First-run setup and doctor

## Sub-features

- `/setup` (first run, and whenever something recording, transcription or processing needs is missing) and `/doctor` (menu bar → **Doctor…**): the same four checks, each with its fix.
  1. **Transcription model**: `ggml-large-v3-turbo.bin` (required) and the Silero VAD model (optional) into `<TAPE_HOME>/models`. **Download** with live progress (bytes of total, bar), **Pause**, **Resume download** from the `.part` file (HTTP Range), SHA-256 check before the file gets its final name; a mismatch deletes the file. A model found elsewhere (`TAPE_WHISPER_MODEL`, the default home) counts as present.
  2. **Microphone and Screen & System Audio Recording**: state from the app over the native bridge (`tapeQuery`); **Allow** shows the macOS prompt the first time, then opens the System Settings pane; **Quit and reopen Tape** while screen recording is not granted. In a browser: no badge, a pointer to the Tape window.
  3. **Browser extension**: done once an extension is connected; otherwise, when `CHROME_WEB_STORE_ID` is set in `apps/daemon/src/core/extension.ts` (or `TAPE_CHROME_WEB_STORE_ID` in the environment), `GET /api/setup` returns `extension.storeUrl` and Step 3 shows **Install from Chrome Web Store** + **Copy link** with Load unpacked tucked under a disclosure. While `storeUrl` is `null`, it shows the steps for `chrome://extensions` → Developer mode → Load unpacked, with `<TAPE_HOME>/extension` (created by the daemon's startup sync when missing and replaced on release app updates), **Copy path**, and **Show in Finder**.
  4. **Connect an agent**: done once any agent is connected (a stale registration is not); **Connect agent…** opens the same dialog as `/connect`, which registers the launcher `/bin/sh <TAPE_HOME>/bin/tape-mcp`.
- Both: an **Optional → Local AI titles** section under the steps (not counted in "All set"): the engine in use (Apple FoundationModels, local Ollama, or the basic fallback) and a button opening the same **Local AI titles** dialog as the library header (`GET /api/titles`, `POST /api/titles/pull`, SSE `titles` on the shared `/api/stream`).
- Doctor only: **Environment** (daemon URL, data folder, checkout, ffmpeg / ffprobe / whisper-cli paths; a release app's own `Contents/Helpers` copies come first).
- **Copy Diagnostics** (menu bar item, and **Copy diagnostics** on `/doctor`): one text block for a bug report. The app writes its version, macOS and permissions; the daemon (`GET /api/diagnostics`, text) writes the setup report, `/api/health`, connected browsers with the extension version and build, and the tail of `~/Library/Logs/Tape/daemon.log`. Tokens, query values and e-mail addresses are redacted; home paths read `~` and what lies under them `<path>`, except Tape's own folders (`apps/daemon/src/core/diagnostics.ts` and its Swift twin, one shared fixture). In a browser the block says the app part was not checked.
- Setup in progress: the app keeps `setupOpen` in its defaults (`SetupProgress` in `Setup.swift`), set when it opens on `/setup` at launch and cleared when the page posts `setupDone` over the bridge: **Skip for now**, **Open library**, the header's **Library**, or every step done. `/doctor` never posts it.
- Library: a banner links to setup while the whisper model is missing (with download progress) or a tool is missing.
- Recording works without the model: the transcript gets status `waiting`, and the daemon transcribes those recordings when the download finishes.

## How to get to it (user POV)

1. First launch of Tape.app opens the window on **Set up Tape**; so does any launch while a permission, the model or a tool is missing, and every launch until setup is finished or skipped (the relaunch a screen recording grant forces lands back on it). `open tape://setup`, `open tape://doctor`.
2. Menu bar → **Doctor…** (reads **Finish Setting Up Tape…** while something is missing or setup is unfinished). In the window: **Settings → Open Doctor**, and the library header's **No browser extension connected**.
3. In any browser: http://localhost:47823/setup or /doctor (permissions only show in the window).

## Driving it with Playwright and a fixture server

`journey.ts` sections 11–14 do all of this; nothing touches the real models folder or Hugging Face.

- A second daemon with an empty `TAPE_HOME` and `HOME` under `$RUN/fresh/` (with `TAPE_VERIFY_APP`, the app's bundled daemon in the no-Homebrew sandbox), `TAPE_WHISPER_MODEL` / `TAPE_VAD_MODEL` unset, and `TAPE_WHISPER_MODEL_URL` / `_SHA256` and `TAPE_VAD_MODEL_URL` / `_SHA256` pointed at a local fixture server (a 2 MB random "model" with Range support; modes corrupt → cut → ok).
- Endpoints: `GET /api/setup` (`SetupReport`), `POST /api/models/download` (202, starts every missing model), `DELETE /api/models/download` (pause), SSE `event: models` on `/api/stream`.
- The UI reads `/api/setup` through `useSetupReport` in `apps/ui/src/queries.ts` (polled every 2 s on `/setup`, not on the library banner); `event: models` writes into that cache. The journey checks `/setup` opens one `/api/stream`, and that a library tab left open drops its banner when the download finishes, which only the stream can do.
- The fresh daemon is then restarted under an open library (11b): `meta.json` is edited while no daemon runs, and the page must show it after the stream reconnects, then take a live rename again.
- The window's bridge is stood in for with `page.addInitScript` defining `window.tapeNative` and `webkit.messageHandlers.{tape,tapeQuery}`.

| Target           | Selector                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------- |
| A step           | `[data-testid='setup-model' \| 'setup-permissions' \| 'setup-extension' \| 'setup-agent']`, `data-done`    |
| A model row      | `[data-model='whisper'][data-status='missing' \| 'downloading' \| 'verifying' \| 'present' \| 'failed']`   |
| Progress bar     | `[data-model='whisper'] [data-slot='progress']`                                                            |
| Buttons          | `getByRole("button", { name: /^Download/ })`, `/^Resume download/`, `"Pause"`                              |
| Permission row   | `[data-permission='microphone' \| 'screen'][data-state=…]`                                                 |
| Extension folder | `getByTestId("extension-folder")`                                                                          |
| Store link       | `getByTestId("extension-store-link")`                                                                      |
| Environment      | `getByTestId("setup-environment")`                                                                         |
| Library banner   | `getByTestId("setup-banner")`                                                                              |
| Copy diagnostics | `getByTestId("copy-diagnostics")` (doctor only)                                                            |
| Local AI titles  | `getByTestId("setup-titles")` (`data-ai="true"` when Apple or Ollama titles)                               |
| Still loading    | `getByTestId("setup-loading")` ("Checking this Mac…", until report, agents, permissions and titles answer) |

Screenshots: `$RUN/evidence/ui/setup-first-run.png`, `setup-downloading.png`, `setup-interrupted.png`, `setup-model-done.png`, `setup-store-link.png`, `doctor-permissions-missing.png`, `doctor.png`, `doctor-titles.png`, `doctor-diagnostics-copied.png`; the copied block in `$RUN/evidence/diagnostics.txt`.

## Gotchas

- Never download the real model in a run: always set both `TAPE_*_MODEL_URL` variables; the pinned URLs point at Hugging Face.
- The run's main daemon reads the user's models through `TAPE_WHISPER_MODEL`, so its model step is done and its download button never shows; first-run behaviour needs the fresh daemon.
- Progress events are throttled to 4 per second; a fixture that sends everything at once finishes before the UI shows a bar.
- Layout shift: the step list, the environment and the footer render only once `/api/setup`, `/api/agents`, `/api/titles` and (in the window) the permissions have answered (the optional Local AI titles section sits between the steps and the footer, so it waits with them), and the library renders nothing under its heading until `/api/setup` has answered (the banner goes above the list). The journey cold-loads `/`, `/setup` and `/doctor` on Slow 4G on both daemons, the fresh one at 1440 and 390px, and wants CLS < 0.01; a failure names the elements that moved.
- The setup page polls `/api/setup` every 2 s; the extension step turns done within that after the browser connects.
- Copy diagnostics reads `~/Library/Logs/Tape/daemon.log` under the daemon's HOME: in a run that is `$RUN/fake-home`, where the journey writes a hostile log first. The run's own daemon output is `$RUN/daemon.log`, not that file. The browser copy needs `clipboard-read`/`clipboard-write` granted to the page's origin.
- TCC prompts, the System Settings panes, **Quit and reopen Tape**, the window opening on launch (and on `/setup` again after the relaunch), and the menu's **Copy Diagnostics** on the real pasteboard need the real app: human steps.
