// How many tokens get_recording hands an agent for a recording: the viewer shows it next to Copy ref.
// Counted locally, without a model: an estimate, not the tokenizer's exact answer.
import type { RecordingStore } from "./store.ts";
import { renderScreenshotOverview } from "./screenshot.ts";
import { renderOverview } from "./timeline.ts";
import type { IndexedEvent, RecordingMeta } from "./types.ts";
import type { ParsedRecordingRef } from "./refs.ts";

/**
 * Claude's tokens in `text`, estimated from what it is made of. Fitted on get_recording overviews and English prose
 * counted by Claude (Opus and Haiku 5.5 agree): within ±6% on each. A letter costs least (words are few tokens), a
 * digit more (numbers split into short runs), punctuation and symbols most (URLs, paths, timestamps, markdown).
 * chars / 4, the usual rule, counts these overviews at half their real size.
 */
export function estimateTokens(text: string): number {
  const letters = count(text, /\p{L}/gu);
  const digits = count(text, /\p{N}/gu);
  const symbols = count(text, /[^\s\p{L}\p{N}]/gu);
  return Math.round(letters * 0.23 + digits * 0.75 + symbols * 1.9);
}

function count(text: string, re: RegExp): number {
  let n = 0;
  for (const _ of text.matchAll(re)) n++;
  return n;
}

/** The longest edge Claude takes in: a larger picture is scaled down before it is counted. */
const MAX_IMAGE_EDGE = 1568;
/** get_recording sends a screenshot at most this tall (scaledImage's default "large"). */
const SENT_HEIGHT = 1080;

/** Claude's tokens for a picture of `width`×`height` sent by get_recording: about one per 750 pixels. */
export function imageTokens(width: number, height: number): number {
  let w = width;
  let h = height;
  if (h > SENT_HEIGHT) {
    w = (w * SENT_HEIGHT) / h;
    h = SENT_HEIGHT;
  }
  const edge = Math.max(w, h);
  if (edge > MAX_IMAGE_EDGE) {
    w = (w * MAX_IMAGE_EDGE) / edge;
    h = (h * MAX_IMAGE_EDGE) / edge;
  }
  return Math.ceil((w * h) / 750);
}

/** get_recording's text for a recording or screenshot, as an agent reads it. One source for the tool and the count. */
export async function overviewText(
  store: RecordingStore,
  meta: RecordingMeta,
  events: IndexedEvent[],
  focus?: ParsedRecordingRef,
): Promise<string> {
  if (meta.kind === "screenshot") return renderScreenshotOverview(meta, events, focus);
  const [transcript, keyframes, ocr] = await Promise.all([
    store.readTranscript(meta.id),
    store.readKeyframes(meta.id),
    store.readOcr(meta.id),
  ]);
  return renderOverview(meta, events, transcript, focus, { keyframes, ocr });
}

/** What the ref the viewer copies costs an agent: get_recording's text, plus a screenshot's picture. */
export async function refTokens(store: RecordingStore, meta: RecordingMeta): Promise<number> {
  const events = await store.readEvents(meta.id, meta);
  const text = estimateTokens(await overviewText(store, meta, events));
  const s = meta.screenshot;
  return meta.kind === "screenshot" && s ? text + imageTokens(s.width, s.height) : text;
}
