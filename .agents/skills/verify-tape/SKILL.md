---
name: verify-tape
description: "Prove a Tape change works in the running product, not only in tests: an isolated daemon, the real extension in Chromium, MCP over stdio and the viewer, with evidence kept on disk. Use before opening a PR or reporting done on a change to the daemon, extension, MCP server, transcription or viewer UI, and when asked to verify, demo or reproduce behaviour there."
---

# Verify Tape

Tape has four surfaces (see the README's diagram): the Swift menu bar app (`apps/macos`), the Node daemon with the viewer UI (`apps/daemon`, `apps/ui`), the MV3 extension (`apps/extension`) and the stdio MCP server (`apps/daemon/src/mcp/main.ts`). Three of them run fully isolated from the user's own Tape. The app does not: it hard-codes port 47823 and the default library, so its capture is a **human step** (see [Human steps](#human-steps)).

The user's Tape.app and its daemon on **:47823** stay untouched, and so does `~/Library/Application Support/Tape/recordings`. Every command below targets a **run**: a directory with its own port, `TAPE_HOME`, fake `HOME`, Chromium profile and `evidence/`.

All paths are from the repo root. Scripts live in `.agents/skills/verify-tape/scripts/` (`$S` below).

## Launch

```sh
S=.agents/skills/verify-tape/scripts
RUN=$($S/launch.sh)          # prints the run dir, e.g. $TMPDIR/tape-verify/20261205-175258-13179
```

- Picks a free port (or `TAPE_VERIFY_PORT`), refuses 47823 and taken ports. Runs root: `TAPE_VERIFY_ROOT` (default `$TMPDIR/tape-verify`).
- Builds `apps/ui` if `apps/ui/dist` is missing (log in `$RUN/ui-build.log`).
- Starts `node apps/daemon/src/daemon/main.ts` with `TAPE_HOME=$RUN/home`, `HOME=$RUN/fake-home`, `TAPE_PORT`, `TAPE_URL`, and the user's whisper models passed read-only via `TAPE_WHISPER_MODEL` / `TAPE_VAD_MODEL`.
- **Ready signal**: `GET http://127.0.0.1:$TAPE_PORT/api/health` returns `{"ok":true,…}` (launch.sh waits up to 10 s, then prints the run dir and exits 0). The daemon log line `listening on http://localhost:<port>  (data: "<TAPE_HOME>/recordings")` confirms the data root.
- Builds `apps/macos` (debug, log in `$RUN/swift-build.log`) and gives the daemon `TAPE_OCR_HELPER=apps/macos/.build/debug/Tape`, so processing reads screen text with this checkout's `Tape --ocr`. `TAPE_VERIFY_OCR=0` skips it.
- Writes `$RUN/run.env` (sourceable: `TAPE_HOME`, `TAPE_PORT`, `TAPE_URL`, `TAPE_DAEMON_PID`, `TAPE_OCR_HELPER`, …) and `$RUN/daemon.log`.
- **Teardown**: `$S/cleanup.sh "$RUN"` (see [Cleanup](#cleanup)).

### A release build

To prove a release `Tape.app` (`apps/macos/build.sh --release`, layout in `apps/macos/RELEASE.md`), launch its daemon instead of the checkout's:

```sh
RUN=$(TAPE_VERIFY_APP=dist/Tape.app $S/launch.sh)
```

`launch.sh` copies the app into `$RUN/app/` (outside the repo, as onto another Mac), puts an older extension copy in `$RUN/home/extension`, and starts `Contents/Helpers/node Contents/Resources/daemon/main.mjs` from `Contents/Resources` with only `HOME`, `USER`, `TMPDIR`, the `TAPE_*` variables and a PATH of `Contents/Helpers` plus system folders. It runs under `sandbox-exec -f $RUN/no-homebrew.sb`, which denies reads of `/opt/homebrew` and `/usr/local`, as on a Mac without Homebrew. The journey then loads the bundle's extension, runs the MCP server with the command the daemon registers for agents (`/bin/sh $TAPE_HOME/bin/tape-mcp`, the launcher, in the same sandbox, `PATH=/usr/bin:/bin`), and adds checks for the bundled daemon, the extension copy it replaced, that command, the bundled ffmpeg, ffprobe and whisper-cli (present, system libraries only), the shipped `licenses/THIRD_PARTY_NOTICES.md` and `Tape-LICENSE`, and the sandbox. Poster, frames and transcript then prove the app's own media tools, and keyframes its ffmpeg's `rawvideo` encoder and muxer. As Daemon.swift does, the daemon gets `TAPE_APP_BINARY`, here a probe (`$RUN/bin/Tape`) that logs each call to `$RUN/ocr-calls.log` before running the app's own binary, so `ocr.json` provably comes from the app's `Tape --ocr`. `TAPE_VERIFY_OCR=0` for both `launch.sh` and `journey.ts` starts the release daemon with `TAPE_OCR=0` and checks the recording is ready with keyframes, no `ocr.json` and no call. The release journey also forces a V8 optimization and, with speech enabled, checks that whisper-cli transcribes with Metal. At the end it registers Cursor in the run's fake `HOME`, moves the app copy to `$RUN/app/Applications/Tape.app` and starts it again with `move-app.sh`, and checks that the registration still shows as connected and its command, spawned in the same sandbox with only the fake `HOME` and a system PATH, still answers MCP. `mcp.sh` still runs the checkout's MCP server.

## Doctor

```sh
$S/doctor.sh            # machine + repo prerequisites
$S/doctor.sh "$RUN"     # plus this run's daemon: pid alive, health, isolated data root, UI served
```

Read-only: changes, starts and kills nothing. Lines read `ok` / `WARN` / `FAIL`; exit 1 on any `FAIL`. It checks node ≥ 22.23.4, ffmpeg/ffprobe, whisper-cli and models, `say`, `node_modules`, `apps/ui/dist`, Playwright Chromium, and reports (never touches) the user's daemon on :47823. Fix every `FAIL` before driving; a `WARN` blocks only the feature it names (no whisper → transcription).

## Drive

The **journey** is the default proof. It is the main user path end to end:

```sh
node $S/journey.ts "$RUN"                 # add --no-speech to skip whisper, --headed to watch
```

1. Serves a test page (POST `/api/save` → 500, XHR, console error, uncaught exception, 404 image, email + password fields).
2. Loads a copy of the real extension (only the port rewritten) into Playwright Chromium; waits until `/api/health` lists it.
3. Opens the tab, then starts a recording with `POST /api/recordings {"captureScope":"activeTab"}`, the same call `Daemon.swift` makes.
4. Reloads, types, clicks **Save changes**.
5. Writes a video to the returned `videoPath` (a still of the test page, then from 0:10 a terminal showing an error no event carries, + `say -v Samantha` voiceover), then `POST /api/recordings/<id>/stop` with the app's body. This stands in for ScreenCaptureKit + mic.
6. Waits for `status: "ready"`, checks the stored events, meta, keyframes and OCR text, calls the MCP tools over stdio (`get_frames` mode `changes`, search by on-screen text), opens `/r/<id>` (filter finds the terminal's text) and `/` in the browser.
7. First run: starts a second daemon with an empty home and its model URLs on a local fixture server, records before the model exists, then drives `/setup` through a checksum failure, an interrupted download and a resume; checks `/doctor` with a stand-in for the window's bridge and **Connect agent…** (see [`features/setup.md`](features/setup.md)).
8. Data retention: a third daemon on a seeded older library (no `settings.json`) proves the upgrade's grace period and notice, Settings → Save moving a recording to the Trash, the start pass, and Never (see [`features/retention.md`](features/retention.md)).
9. A screenshot: a page fails while nothing records, the journey sends a PNG to `POST /api/screenshots` as the app does, and checks the stored files, the browser context, MCP, the editor's save and the viewer (see [`features/screenshots.md`](features/screenshots.md)).
10. Another machine: adds one in **Connect agent → Remote machine**, reads the recording over HTTP with its token, then removes it (see [`features/remote-machines.md`](features/remote-machines.md)).

Every check lands in `$RUN/evidence/summary.json`; exit 0 only when all pass.

For one feature at a time, start from its file in [`features/`](features/README.md): each maps the sub-features, the user's path to them, the exact commands and selectors, and the gotchas.

Single calls against a run:

```sh
source "$RUN/run.env"
curl -s "http://127.0.0.1:$TAPE_PORT/api/recordings" | jq
$S/mcp.sh "$RUN" get_recording '{"recording":"<id>"}'
$S/mcp.sh "$RUN" get_frames '{"recording":"<id>","mode":"overview"}' "$RUN/evidence/frames"
node apps/daemon/scripts/ui-screenshots.ts "http://localhost:$TAPE_PORT" <id> "$RUN/evidence/ui"
```

Every request needs `Host: 127.0.0.1:<port>` or `localhost:<port>` (anything else gets 403, against DNS rebinding). Non-GET requests need no `Origin` header (curl), the daemon's own origin or the extension's; any other origin gets 403.

## Evidence

A feature counts as verified only when:

- It went through the **real user path**: the real extension in a real browser, the daemon's HTTP API as the app calls it, the MCP server over stdio as an agent spawns it, the viewer as a person opens the link. Calling internal functions or seeding `events.jsonl` by hand proves the store, not the feature.
- Its **side effects** are checked where they land: files in `$TAPE_HOME/recordings/<id>/` (meta.json, events.jsonl, poster.jpg, transcript.*), values in them (status, redacted headers, masked password), and what an agent reads back.
- The proof is on disk in `$RUN/evidence/`: `summary.json` (every check, pass/fail, detail), `recording/` (copies of the stored files), `mcp/<tool>.txt` (each tool's text output), `frames/*.jpg`, `ui/*.png` (viewer, library, test page).
- A failing check is diagnosed, then the product or the journey's _setup_ is fixed. A check stays as strict as the user's expectation; loosening it until it passes is a fake pass.

Report the run dir, `N/N checks passed`, and the evidence paths. Name anything that stayed unverified.

## Cleanup

```sh
$S/cleanup.sh "$RUN"               # stop this run's daemon, keep everything
$S/cleanup.sh "$RUN" --purge-data  # also delete home, fake-home, chromium-profile, extension, media, app
```

Kills only `TAPE_DAEMON_PID`, and only after confirming it is `daemon/main.ts` (or the run's app copy's `daemon/main.mjs`) listening on the run's port; unregisters the run's app copy from Launch Services; closes leftover Chromium for this run's profile. `$RUN/evidence`, `run.env` and `daemon.log` always survive. Confirm afterwards: the run's port is free, the user's :47823 listener has the same pid as before.

## Helpers

| Script        | Invocation                                           | Does                                                                                         |
| ------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `launch.sh`   | `RUN=$([TAPE_VERIFY_APP=<Tape.app>] $S/launch.sh)`   | Isolated daemon (the checkout's, or a release app's); prints run dir after the ready signal. |
| `doctor.sh`   | `$S/doctor.sh ["$RUN"]`                              | Read-only health check.                                                                      |
| `journey.ts`  | `node $S/journey.ts "$RUN" [--no-speech] [--headed]` | The end-to-end journey with checks and evidence. `TAPE_VERIFY_VOICE` picks the `say` voice.  |
| `mcp.sh`      | `$S/mcp.sh "$RUN" <tool> '<json>' [imageDir]`        | One MCP tool over stdio against the run's library.                                           |
| `move-app.sh` | `$S/move-app.sh "$RUN"`                              | Release runs only: moves the app copy to another folder and starts its daemon from there.    |
| `cleanup.sh`  | `$S/cleanup.sh "$RUN" [--purge-data]`                | Stops only what launch started; evidence survives.                                           |

Repo scripts reused: `apps/daemon/scripts/mcp-call.ts` (forwards `TAPE_*` to the MCP child; the SDK's stdio transport passes only `HOME`/`PATH`-style variables otherwise), `apps/daemon/scripts/ui-screenshots.ts`. The automated suites (`bun run test`, `bun run test:e2e`, `bun run typecheck`) complement this skill; they do not replace a journey. For the viewer UI they carry the checks: the player, view modes, renames, Copy link, 320px and the window header are tests in `e2e/` (`e2e/README.md`), and the journey keeps the viewer on the recording it captured.

## Human steps

These need a person at the Mac. Ask for them explicitly and list them as unverified when nobody did them.

1. **Tape.app capture**: `bun run tape:use` (this _replaces_ the user's running Tape with this checkout, so only with the user's go-ahead), then record with ⌃⌥⌘R. Permissions survive rebuilds (local signing identity, `apps/macos/signing.sh`); macOS asks only on the first build with it. Verifies: display under the pointer, mic audio, video timing (`startedAtMs` from the first frame), link copied on stop, menu (**Capture Active Tab Only**, recent recordings), `tape://` URLs, the WKWebView window and its native bridge (record button, pasteboard copy).
2. **Extension in the user's browser**: loaded once, unpacked, from `~/Library/Application Support/Tape/extension`, which `tape:use` syncs from the checkout; it reloads itself within seconds of the switch (up to 30 s if its service worker was asleep). It talks to :47823 only, so this exercises the user's real daemon and library; the popup should read "Connected to Tape on this Mac".
3. **Release Tape.app on a Mac without the repo**: copy a release build to a fresh user account (no Homebrew Node, no checkout), open it via **Open Anyway**, record with ⌃⌥⌘R, open the library. If the menu says the daemon did not start, read `~/Library/Logs/Tape/daemon.log` (a blocked `Contents/Helpers/node` would show here). The isolated run above covers the daemon, extension, MCP and viewer from the bundle, but not the app starting it, capture or the menu.
4. **Connect agent → Add** against a real agent config: the isolated daemon writes only into `$RUN/fake-home`; registering with the user's real Claude Code / Cursor / etc. is the user's call.
5. **Screenshots in Tape.app** (after `tape:use`, with the user's go-ahead): ⌃⌥⌘S, the three menu items and `open tape://capture/window`; the overlay on every display and over a full-screen app (crosshair, size label, Space to pick a window, Esc); the picture at native resolution without Tape's own overlay in it; the thumbnail (Copy, Copy Ref, Edit, drag into another app, gone after 7 s); the editor (each tool, crop, undo and redo, Copy, Done and closing the window both saving; the viewer and `get_recording` then show the annotated picture); **Settings…** → **Screenshots** → **Change…** and **Reset**; the screen recording prompt on a Mac that has not granted it; a browser tab's errors arriving with a screenshot taken over the user's own browser.
6. **A real second machine over the real Tailscale**: the run's Tailscale is a stand-in. [`features/remote-machines.md`](features/remote-machines.md) → Over the real Tailscale has the steps; they add a `tailscale serve` port on the user's Mac for as long as the run lasts, so ask first.
