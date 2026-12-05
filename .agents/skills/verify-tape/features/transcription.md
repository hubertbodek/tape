# Local voiceover transcription

## Sub-features

- After stop, processing probes the video, writes `poster.jpg`, and, when the video has audio, runs whisper.cpp locally (`large-v3-turbo`, optional Silero VAD).
- `meta.transcript`: `pending` → `done` with `language` and `model`, or `failed` with `error`, or `none` without audio.
- `transcript.json` (segments in ms) and `transcript.vtt`; segments ≤ 90 chars, split on words; `[BLANK_AUDIO]`-style noise dropped.
- `TAPE_LANGUAGE` (default `auto`) sets the language; mixed Polish/English is the target case.
- Voiceover appears in the MCP timeline, `get_transcript`, the viewer's Transcript tab and the live "Voiceover" card under the video.

## How to get to it (user POV)

1. One-time setup: `brew install whisper-cpp ffmpeg` and the models in `~/Library/Application Support/Tape/models/` (README → Setup).
2. Record with the microphone on (menu setting), talk while showing the problem, stop.
3. The library card says "<lang> transcript" once processing finishes; the viewer plays the words in sync.

## Driving it with ffmpeg + say + journey.ts

```sh
node .agents/skills/verify-tape/scripts/journey.ts "$RUN"          # speech on by default
TAPE_VERIFY_VOICE=Zosia node .agents/skills/verify-tape/scripts/journey.ts "$RUN"   # change voice (the check expects English words)
```

- The journey writes `say -v Samantha` speech into the video (`adelay` 500 ms) and passes `hasAudio: true` on stop.
- The daemon reads the user's models read-only through `TAPE_WHISPER_MODEL` / `TAPE_VAD_MODEL` from `run.env`.
- Checks: `meta.transcript.status == "done"` and `language == "en"`; `get_transcript` text contains "save" and "timeout". Files in `$RUN/evidence/recording/transcript.{json,vtt}`.
- Re-run processing on an existing recording: `curl -X POST http://127.0.0.1:$TAPE_PORT/api/recordings/<id>/process`.
- Polish speech and model presence are also covered by `npm test` (`apps/daemon/test/integration.test.ts`, fixture `say -v Zosia`, cached in `$TMPDIR/tape-test-fixtures`).

## Gotchas

- `say` without `-v` uses the Mac's locale voice; on a Polish Mac that voice reads English text with Polish phonetics and whisper's auto-detect returned `ru` with Cyrillic text. Match the voice to the text; this is a fixture issue, not a product bug.
- The model lookup falls back to the default home's `models/` when `TAPE_HOME` has none. The launch passes the paths explicitly because the daemon runs with a fake `HOME`.
- Missing model → `transcript.status: "failed"` while the recording is still `ready`. Check the transcript status, not only the recording status.
- First model load is slow (seconds to tens of seconds); the journey waits up to 5 minutes for `ready`.
- Real microphone capture and its TCC permission are a human step (see recording.md).
