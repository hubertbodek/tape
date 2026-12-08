import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { extractFrame, probe } from "./media.ts";
import { addFromOcr } from "./redact.ts";
import { indexScreen, type ScreenIndex, type ScreenOptions } from "./screen.ts";
import type { RecordingStore } from "./store.ts";
import { generateTitle, type TitleOptions } from "./title.ts";
import { modelPath, transcribe, writeTranscript } from "./transcribe.ts";
import type { RecordingMeta } from "./types.ts";

export interface ProcessOptions {
  /** Skip whisper (tests, or when the user turned it off). */
  transcribe?: boolean;
  language?: string;
  /** The whisper model to use; without it on disk the transcript waits (status "waiting"). */
  model?: () => string;
  /** The VAD model to use, null for none; default: next to the whisper model. */
  vad?: () => string | null;
  /** Visual-change keyframes and on-screen text (screen.ts); `false` skips both. */
  screen?: ScreenOptions | false;
  /** Local auto-title options (Apple FoundationModels → local Ollama → deterministic). */
  title?: TitleOptions;
  onStatus?: (meta: RecordingMeta) => void;
}

/**
 * Turns a stopped recording into a readable one: measures the video, makes a poster, transcribes the voice and
 * finds the keyframes and their text locally. Safe to run again on the same recording: keyframes already on disk
 * are kept, so a transcript that waited for its model does not read the screen twice.
 */
export async function processRecording(store: RecordingStore, id: string, opts: ProcessOptions = {}): Promise<RecordingMeta> {
  const notify = (m: RecordingMeta) => {
    opts.onStatus?.(m);
    return m;
  };
  const videoFile = store.file(id, "video.mp4");
  let meta = await store.updateMeta(id, (m) => {
    m.status = "processing";
  });
  notify(meta);

  if (!existsSync(videoFile)) {
    meta = await store.updateMeta(id, (m) => {
      m.status = "failed";
      m.error = "video.mp4 is missing";
    });
    return notify(meta);
  }

  try {
    const info = await probe(videoFile);
    meta = await store.updateMeta(id, (m) => {
      m.durationMs = info.durationMs;
      // The video is the source of truth for the window events are matched against.
      m.endedAtMs = m.startedAtMs + info.durationMs;
      m.video = { file: "video.mp4", width: info.width, height: info.height, hasAudio: info.hasAudio };
      m.transcript = { status: info.hasAudio && opts.transcribe !== false ? "pending" : "none" };
    });
    notify(meta);

    const poster = await extractFrame(videoFile, Math.min(1000, info.durationMs / 2), { size: "small", durationMs: info.durationMs });
    await writeFile(store.file(id, "poster.jpg"), poster);

    // Reading the screen (decoder and Neural Engine) runs beside whisper; its meta lands after the transcript's, never at once.
    const screenTask: Promise<ScreenIndex | { error: string }> | null =
      opts.screen === false || existsSync(store.file(id, "keyframes.json"))
        ? null
        : indexScreen(videoFile, info.durationMs, opts.screen ?? {}).catch((err: Error) => ({ error: err.message.slice(0, 500) }));

    const model = (opts.model ?? modelPath)();
    if (info.hasAudio && opts.transcribe !== false && !existsSync(model)) {
      // Recording works without the model; the daemon transcribes this one once the download finishes.
      meta = await store.updateMeta(id, (m) => {
        m.transcript = { status: "waiting", error: "Waiting for the transcription model (Tape → Setup downloads it)" };
      });
    } else if (info.hasAudio && opts.transcribe !== false) {
      try {
        const result = await transcribe(videoFile, { language: opts.language, model, vad: opts.vad?.() });
        await writeTranscript(store.dir(id), result.segments);
        meta = await store.updateMeta(id, (m) => {
          m.transcript = { status: "done", language: result.language, model: result.model };
        });
      } catch (err) {
        meta = await store.updateMeta(id, (m) => {
          m.transcript = { status: "failed", error: (err as Error).message.slice(0, 500) };
        });
      }
    }

    if (screenTask) {
      const screen = await screenTask;
      if ("error" in screen) {
        meta = await store.updateMeta(id, (m) => {
          m.screen = { status: "failed", error: screen.error };
        });
      } else {
        await store.writeScreen(id, screen.keyframes, screen.ocr);
        // Secrets the keyframes show are masked in every frame sent to an agent (redact.ts).
        const ocr = screen.ocr;
        if (ocr) await store.updateRedactions(id, (r) => addFromOcr(r, ocr, info.durationMs));
        meta = await store.updateMeta(id, (m) => {
          m.screen = {
            status: "done",
            keyframes: screen.keyframes.length,
            ...(screen.ocr && { ocr: "vision" as const }),
            tookMs: screen.tookMs,
            ...(screen.ocrError && { error: `OCR failed: ${screen.ocrError}` }),
          };
        });
      }
    }

    // OCR text stays out of the title prompt: it is whatever the screen showed, background windows included.
    // Never over a title the user set; a generated one is redone, e.g. once a waiting transcript arrives.
    let generatedTitle: string | undefined;
    if (!meta.title || meta.titleGenerated) {
      try {
        const [events, transcript] = await Promise.all([store.readEvents(id, meta), store.readTranscript(id)]);
        const generated = await generateTitle({ transcript, language: meta.transcript?.language, events }, opts.title);
        generatedTitle = generated?.title;
      } catch {
        // Title generation is best-effort and must never fail a recording.
      }
    }

    meta = await store.updateMeta(id, (m) => {
      if (generatedTitle && (!m.title || m.titleGenerated)) {
        m.title = generatedTitle;
        m.titleGenerated = true;
      }
      m.status = "ready";
      delete m.error;
    });
    return notify(meta);
  } catch (err) {
    meta = await store.updateMeta(id, (m) => {
      m.status = "failed";
      m.error = (err as Error).message.slice(0, 500);
    });
    return notify(meta);
  }
}
