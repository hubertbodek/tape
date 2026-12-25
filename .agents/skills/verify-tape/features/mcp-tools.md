# Agent reads a recording (MCP)

## Sub-features

- `list_recordings`: newest first, with `tape://` refs (`tape://<n>/<slug>`); optional `query` searches titles, transcripts, URLs, console errors, clicks, typed text, then the on-screen text in `ocr.json` (case and diacritics ignored: macOS 15's Vision has no Polish and reads "można zapisać" as "mozna zapisac"; it misreads ł as "t" and ź as "é", which no search can undo).
- Screen keyframes and OCR (processing, `apps/daemon/src/core/screen.ts`): one ffmpeg pass at 1 fps finds the frames that differ from the last keyframe; `Tape --ocr` (`TextRecognizer.swift`, Apple Vision) reads their text into `ocr.json` with boxes as 0..1 fractions from the top left; `get_recording` lists the changes in its header and timeline (`[0:10] Screen changed: "<new lines>"`) and the text at a focused `@time`.
- `get_recording`: accepts `tape://<n>`, `tape://<n>/<slug>`, `tape://<n>/@M:SS`, `tape://<n>/@M:SS-M:SS`, `tape://<n>#<index>`, `tape://latest`, an id, or a legacy link; waits briefly while `status: "processing"`; auto-expands focused events (`#index`) or moments (`@time`) above one timeline of voiceover, navigations, tab switches, clicks, typing, API calls and console errors as `[M:SS #index]`. Successful reads that no click or typing asked for, or that load the page a click opened, are folded into one last line, `+ N successful GET requests to M hosts (get_network to list them)`; the rule is `backgroundRequests()` in `apps/daemon/src/core/background.ts`.
- `get_frames`: `overview` grid (12 cells), `at` timestamps, `window` with `count` (inherits `@time`, `@from-to` or `#index` anchors from the ref), `changes` (only the keyframes in `keyframes.json`, each with its `ocr.json` text; an anchor narrows the window, `count` thins evenly; recordings without keyframes get them computed on the fly, without text); `size` small/medium/large/full; `region` crop; max 30 frames; refuses while `status: "recording"`. Read-only (`readOnlyHint: true`), like every tool but `save_frames`: Claude Code's plan mode refuses the rest.
- `save_frames`: writes the frames at `at` (ms, max 30) as JPEGs into `saveTo` (absolute directory, created if missing) and returns the paths, no images; same `size` and `region`; the only tool with `readOnlyHint: false`.
- `get_transcript`: `vtt` / `text` / `json`; waits briefly while processing; "still being made" if still pending.
- `get_network`: filters `statusCode` (`5xx`, `failed`), `method`, `host`, `contentType`, `index`, `fromMs`/`toMs` (inherits `#index` / `@time` anchors); failed requests carry bodies by default; `headers: true`.
- `get_console`, `get_events`: levels, types, windows, pagination (`More: after=N`), `format: "json"` (inherit anchors).
- Resources: `tape://latest` and `tape://{+ref}` (`resources/list`, `resources/templates/list`, `resources/read`).

## How to get to it (user POV)

1. Register the server once: menu bar → **Connect Agent…** → **Add**, or `claude mcp add -s user tape -- /bin/sh ~/Library/Application\ Support/Tape/bin/tape-mcp` (the launcher Tape rewrites on every start; `apps/macos/RELEASE.md` → MCP launcher).
2. Stop a recording; the link is on the clipboard.
3. Paste the link to the agent; it calls `get_recording`, then `get_frames` and `get_network`.

## Driving it with the stdio MCP client (mcp.sh, journey.ts)

```sh
S=.agents/skills/verify-tape/scripts
$S/mcp.sh "$RUN" list_recordings '{}'
$S/mcp.sh "$RUN" get_recording '{"recording":"http://localhost:<port>/r/<id>"}'
$S/mcp.sh "$RUN" get_network '{"recording":"<id>","statusCode":["5xx"]}'
$S/mcp.sh "$RUN" get_frames '{"recording":"<id>","mode":"at","at":[1000],"size":"small"}' "$RUN/evidence/frames"
```

- Both spawn `node apps/daemon/src/mcp/main.ts` over stdio, as agents do, with `TAPE_HOME`, `TAPE_PORT`, `TAPE_URL` of the run.
- The MCP server reads the store directly; it does not need the daemon running (frames need ffmpeg).
- `journey.ts` checks: `list_recordings` ids equal the dirs in `$TAPE_HOME/recordings` and every link is on the run port (isolation), `get_recording` has the 500 and the click, folds the test page's `/api/notifications` polling into the summary line while keeping the `GET /api/me` the Save click caused (`mcp/get_recording-timeline.txt`), `get_network` returns every poll by index (`mcp/get_network-all.json`), `get_network` 5xx has `POST <site>/api/save → 500` and the body, `get_console` has the exception, `get_transcript` has the words, `get_frames` returns 2 JPEGs, `save_frames` writes 2 into `$RUN/evidence/frames`, and `tools/list` marks every tool but `save_frames` read-only; the screen part: `keyframes.json` holds exactly the page (0:00) and the terminal (0:10), `ocr.json` has the terminal's `ECONNREFUSED` line with top-left boxes, `get_frames` mode `changes` returns those 2 frames with the screen text, and `list_recordings` finds `ECONNREFUSED` and `można zapisać faktury` only on screen. Outputs in `$RUN/evidence/mcp/<tool>.txt` (`get_frames-changes.txt`, `list_recordings-screen*.txt`), the keyframes saved with `save_frames` in `$RUN/evidence/frames-changes/`.

## Gotchas

- OCR needs `Tape --ocr`. `launch.sh` builds this checkout's `apps/macos` (debug) and passes it as `TAPE_OCR_HELPER`; a release run uses the app's own binary. A daemon started any other way from a checkout runs no OCR on purpose: an older `~/Applications/Tape.app` would not know `--ocr` and would start a second menu bar app. `TAPE_VERIFY_OCR=0` runs the journey without OCR.
- The journey's video is two stills (the test page, then a terminal rendered in the library's own browser so the extension sees no new tab), so a static screen must add no keyframes; a moving test pattern would make every second one.

- The MCP SDK's `StdioClientTransport` passes only `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER` to the child. Without an explicit `env`, `TAPE_HOME` is dropped and the server reads the user's real library. `mcp-call.ts` and `journey.ts` forward it; any new client must too.
- `.mcp.json` registers this checkout's MCP server as `tape-dev`, on the default library of the machine the agent runs on. It is not named `tape` because a project's entry wins over the user's: on another machine it would hide the user's Mac (Connect agent → Remote machine) and answer "No recordings yet". The `tape` and `tape-dev` tools in an agent session read real recordings. Use `mcp.sh` for verification.
- Links use `TAPE_URL`, falling back to `http://localhost:${TAPE_PORT ?? 47823}`. A link on 47823 in a run's output means the env did not reach the server.
- Indexes are stable per stored events, but the timeline hides some (`console.log`, folded background requests), so `#index` numbers skip; that is expected.
- A poll that starts within 1.5 s after a click or typing keeps its line (it reads as that action's request), so the journey compares counts: folded + listed = every poll in the stored events.
- Typing is captured on `change` (blur or Enter), not per keystroke, so the requests of a search-as-you-type field have no typing event before them and count as background.
- `[M:SS]` floors to the second: a fast journey shows everything at `0:00`. Use `format: "json"` for `ms`.
