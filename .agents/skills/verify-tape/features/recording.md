# Recording from the menu bar app

## Sub-features

- Start/stop with ⌃⌥⌘R, the menu bar icon, the window's record button, or `tape://start` / `tape://stop` / `tape://toggle`.
- Records the display under the pointer (ScreenCaptureKit) with the microphone (menu setting, on by default) to `video.mp4` at the `videoPath` the daemon returns.
- **Capture Active Tab Only** (on by default) sends `captureScope: "activeTab"`; off sends `"allTabs"`.
- On stop: `POST /api/recordings/<id>/stop` with the first frame's wall-clock `startedAtMs`, `endedAtMs`, size, `hasAudio`; the link `http://localhost:47823/r/<id>` goes to the clipboard; processing runs (status `recording` → `processing` → `ready` / `failed`).
- Discard (`discard: true`) moves the recording to the Trash (or renames it `.deleted-<ts>` when `TAPE_HOME` is set).
- The app starts the daemon if nothing answers on :47823 and restarts a dead one when the menu opens (log: `~/Library/Logs/Tape/daemon.log`).

## How to get to it (user POV)

1. `bun run app:build`, `open ~/Applications/Tape.app`, allow Microphone and Screen & System Audio Recording, reopen.
2. Press ⌃⌥⌘R, talk and click through the problem, press ⌃⌥⌘R again.
3. Paste the copied link to an agent, or open it in the browser.

## Driving it with curl (the app's HTTP calls) + journey.ts

The daemon half is automated; it is exactly what `apps/macos/Sources/Tape/Daemon.swift` sends:

```sh
source "$RUN/run.env"
B=http://127.0.0.1:$TAPE_PORT
R=$(curl -s -X POST $B/api/recordings -H 'content-type: application/json' -d '{"captureScope":"activeTab"}')
ID=$(echo "$R" | jq -r .id); VIDEO=$(echo "$R" | jq -r .videoPath)
# … put a real mp4 at $VIDEO (journey.ts generates one with ffmpeg + say) …
curl -s -X POST $B/api/recordings/$ID/stop -H 'content-type: application/json' \
  -d "{\"startedAtMs\":$(echo "$R" | jq .startedAtMs),\"hasAudio\":true,\"width\":1280,\"height\":720}"
curl -s $B/api/recordings/$ID | jq '{status, durationMs, video, transcript}'
```

- A second `POST /api/recordings` while one runs → 409. `DELETE` on the running one → 409.
- `journey.ts` runs this path with the extension attached and checks `status: "ready"`, `captureScope`, `sources`, `poster.jpg`.
- Swift-only logic without the UI: `swift test` in `apps/macos` (part of `bun run test`; `CapturePlanTests` covers capture sizing). `swift build` is `bun run typecheck` for the app.

The app capture itself is a **human step** (SKILL.md → Human steps): ScreenCaptureKit and the microphone need TCC grants a script cannot give, and the app cannot be pointed at an isolated daemon.

## Gotchas

- Tape.app hard-codes `http://127.0.0.1:47823` and the default library. Any automated use of the app, `tape://` URLs or ⌃⌥⌘R records into the user's real library.
- `bun run app:build` replaces `~/Applications/Tape.app` with this checkout's build and re-triggers the TCC prompts (ad hoc signature). Do it only with the user's go-ahead.
- The app's Info.plist pins `TapeRoot` to the checkout it was built from. The running app may start a daemon from another worktree; `ps` shows which `main.ts` owns :47823.
- If a daemon already holds :47823, a second `bun run daemon` exits 0 with "port … is taken": a silent no-op, not a start.
- The stop body's `startedAtMs` overrides the create time; it sets the event window. A wrong value shifts or drops every browser event.
