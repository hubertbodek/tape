// Masks secrets in frames before they leave this Mac over MCP. Processing records what the keyframes' OCR shows
// (each keyframe's secrets stay masked until the next keyframe); get_frames then reads each exact frame it is about
// to send that nobody read before, so a secret that scrolled in between keyframes is caught too. Processing samples
// frames its own way, so only get_frames' reads count as scanned. Both land in
// redactions.json as boxes and kinds, never the text. video.mp4 is never changed: the viewer plays it as recorded
// and lists the regions, which the user can turn off or add to.
import { randomUUID } from "node:crypto";
import { activeOcrHelper, ocrAt } from "./screen.ts";
import { detectSecrets, REDACTION_LABELS, type SecretKind } from "./secrets.ts";
import type { RecordingStore } from "./store.ts";
import type { OcrBox, OcrFrame, Redactions, RedactionRegion, RedactionsPatch } from "./types.ts";

/** Two boxes this much alike (intersection over union) are the same spot: the secret did not move. */
const SAME_SPOT = 0.5;
/** Boxes the user can draw or add in one request. */
const MAX_ADD = 50;
/** A drawn box's end when the recording's length is not known yet: past any frame (about 24 days). */
const WHOLE = 2 ** 31;

export function iou(a: OcrBox, b: OcrBox): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

const covers = (r: RedactionRegion, ms: number) => ms >= r.fromMs && ms <= r.toMs;

/** The regions masked at `ms`: on, and covering it. */
export function masksAt(regions: readonly RedactionRegion[], ms: number): RedactionRegion[] {
  return regions.filter((r) => r.enabled && covers(r, ms));
}

/** True when `outer` holds all of `inner`, give or take a rounding error. */
const contains = (outer: OcrBox, inner: OcrBox, e = 0.002) =>
  inner.x >= outer.x - e &&
  inner.y >= outer.y - e &&
  inner.x + inner.w <= outer.x + outer.w + e &&
  inner.y + inner.h <= outer.y + outer.h + e;

/**
 * Adds what a detector found for [fromMs, toMs], except what a found region already masks whole for all of that time,
 * and a secret the user turned off: one of the same kind at the same spot stays off when another frame shows it.
 * A drawn box never stands in for a find: the user may remove it.
 */
export function addFound(r: Redactions, found: ReadonlyArray<{ kind: SecretKind; box: OcrBox }>, fromMs: number, toMs: number): number {
  let added = 0;
  for (const f of found) {
    const here = r.regions.filter((g) => covers(g, fromMs));
    const known =
      here.some((g) => g.enabled && g.source === "auto" && g.kind === f.kind && g.toMs >= toMs && contains(g.box, f.box)) ||
      here.some((g) => !g.enabled && g.kind === f.kind && iou(g.box, f.box) >= SAME_SPOT);
    if (known) continue;
    r.regions.push({ id: randomUUID().slice(0, 8), kind: f.kind, box: f.box, fromMs, toMs, enabled: true, source: "auto" });
    added++;
  }
  return added;
}

/** Records the secrets in processing's OCR: each keyframe's stay masked until the next keyframe (or the end). */
export function addFromOcr(r: Redactions, frames: readonly OcrFrame[], durationMs: number): void {
  frames.forEach((f, i) => {
    const next = frames[i + 1];
    addFound(r, detectSecrets(f.blocks), f.ms, next ? next.ms - 1 : Math.max(f.ms, durationMs));
  });
}

export interface FrameMasks {
  /** The boxes to fill black in each frame, by ms. */
  masks: Map<number, OcrBox[]>;
  /** What was masked in each frame, for the agent: "API key, Token". Absent when nothing was. */
  labels: Map<number, string>;
  /** Said once to the agent when some frames could not be read for secrets. */
  note?: string;
}

/**
 * The masks for frames about to go to an agent. Each frame at `times` that nobody read for secrets is read now, the
 * exact frame extractFrame returns for that ms and durationMs, and what it shows is saved for next time. Without an
 * OCR helper (outside Tape.app, or TAPE_OCR=0) only the regions already known are masked, and the note says so.
 */
export async function masksFor(
  store: RecordingStore,
  id: string,
  video: string,
  times: readonly number[],
  opts: { durationMs?: number; helper?: string | null; timeoutMs?: number } = {},
): Promise<FrameMasks> {
  // The frame extractFrame really returns: a time past the end is the last frame, so it is read and masked as that.
  const frameAt = (ms: number) => (opts.durationMs !== undefined ? Math.max(0, Math.min(ms, opts.durationMs - 50)) : Math.max(0, ms));
  let current = await store.readRedactions(id);
  const unread = [...new Set(times.map(frameAt))].filter((ms) => !current.scanned.includes(ms));
  let note: string | undefined;
  if (unread.length) {
    const helper = opts.helper === undefined ? activeOcrHelper() : opts.helper;
    if (!helper) {
      note =
        "Automatic secret masking could not read these frames (no on-screen text recognition here: it runs inside Tape.app). Only areas found earlier or drawn by the user are masked.";
    } else {
      try {
        const pages = await ocrAt(video, unread, { helper, durationMs: opts.durationMs, timeoutMs: opts.timeoutMs });
        const read = pages.filter((p) => !p.failed);
        const record = (r: Redactions) => {
          for (const page of read) {
            addFound(r, detectSecrets(page.blocks), page.ms, page.ms);
            if (!r.scanned.includes(page.ms)) r.scanned.push(page.ms);
          }
        };
        // What was found is masked now even when it cannot be saved for next time.
        current = await store.updateRedactions(id, record).catch(() => (record(current), current));
        const failed = pages.length - read.length;
        if (failed)
          note = `Automatic secret masking could not read ${failed} frame${failed === 1 ? "" : "s"}. Only areas found earlier or drawn by the user are masked there.`;
      } catch (err) {
        note = `Automatic secret masking failed to read ${unread.length} frame${unread.length === 1 ? "" : "s"} (${(err as Error).message.slice(0, 160)}). Only areas found earlier or drawn by the user are masked.`;
      }
    }
  }
  const masks = new Map<number, OcrBox[]>();
  const labels = new Map<number, string>();
  for (const ms of times) {
    const active = masksAt(current.regions, frameAt(ms));
    if (!active.length) continue;
    masks.set(
      ms,
      active.map((r) => r.box),
    );
    labels.set(ms, [...new Set(active.map((r) => REDACTION_LABELS[r.kind]))].join(", "));
  }
  return { masks, labels, ...(note && { note }) };
}

const unit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const time = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= WHOLE;
/** The smallest box worth masking: a tenth of a percent of the frame each way. */
const MIN_SIDE = 0.001;
const bad = (message: string) => Object.assign(new Error(message), { status: 400 });

/** Applies the viewer's changes. Throws a 400-style error on a malformed patch; nothing is applied then. */
export function applyPatch(r: Redactions, patch: RedactionsPatch, durationMs: number): void {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw bad("the body must be an object");
  const { enabled = {}, remove = [], add = [] } = patch;
  if (
    typeof enabled !== "object" ||
    enabled === null ||
    Array.isArray(enabled) ||
    Object.values(enabled).some((v) => typeof v !== "boolean")
  )
    throw bad("enabled must map region ids to true or false");
  if (!Array.isArray(remove) || remove.some((x) => typeof x !== "string")) throw bad("remove must list region ids");
  if (!Array.isArray(add) || add.length > MAX_ADD) throw bad(`add must list at most ${MAX_ADD} boxes`);
  const boxes = add.map((a) => {
    const b = a?.box;
    if (!b || !unit(b.x) || !unit(b.y) || !unit(b.w) || !unit(b.h)) throw bad("box must be 0..1 fractions of the frame");
    const box = { x: b.x, y: b.y, w: Math.min(b.w, 1 - b.x), h: Math.min(b.h, 1 - b.y) };
    if (box.w < MIN_SIDE || box.h < MIN_SIDE) throw bad("box must have a positive size inside the frame");
    if ((a.fromMs !== undefined && !time(a.fromMs)) || (a.toMs !== undefined && !time(a.toMs)))
      throw bad("fromMs and toMs must be times in ms");
    if (a.toMs !== undefined && a.toMs < (a.fromMs ?? 0)) throw bad("toMs must not be before fromMs");
    const fromMs = Math.round(a.fromMs ?? 0);
    // Without an end, the whole recording; before processing measured it, every frame there will be.
    const toMs = a.toMs !== undefined ? Math.max(fromMs, Math.round(a.toMs)) : Math.max(fromMs, durationMs || WHOLE);
    return { box, fromMs, toMs };
  });
  for (const [regionId, on] of Object.entries(enabled)) {
    const region = r.regions.find((g) => g.id === regionId);
    if (region && typeof on === "boolean") region.enabled = on;
  }
  const removed = new Set(remove);
  r.regions = r.regions.filter((g) => !(g.source === "manual" && removed.has(g.id)));
  for (const { box, fromMs, toMs } of boxes) {
    r.regions.push({ id: randomUUID().slice(0, 8), kind: "manual", box, fromMs, toMs, enabled: true, source: "manual" });
  }
}
