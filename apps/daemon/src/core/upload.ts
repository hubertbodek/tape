// What the Mac sends to a Tape Server, in what order. Shared by the daemon (the sender, daemon/remote.ts) and the server
// (the receiver, apps/server), so the two agree on the names.
//
// Small text files go first and the video last: an agent reads events and the transcript while the video uploads.
// meta.json comes after the files it describes, because a library lists a recording once its meta exists.
// events.jsonl goes byte for byte: event indexes are assigned when events are read (store.ts indexEvents), so #12
// names the same event on both sides only if nothing is dropped, filtered or reordered on the way.
import type { RecordingMeta } from "./types.ts";

export const RECORDING_FILES = [
  "events.jsonl",
  "transcript.json",
  "transcript.vtt",
  "keyframes.json",
  "ocr.json",
  "poster.jpg",
  "meta.json",
  "video.mp4",
] as const;

/** A screenshot's picture goes as image.png (annotations applied) and poster.jpg; nothing else of it does. */
export const SCREENSHOT_FILES = ["events.jsonl", "poster.jpg", "image.png", "meta.json"] as const;

export type UploadFile = (typeof RECORDING_FILES)[number] | (typeof SCREENSHOT_FILES)[number];

export const UPLOAD_FILES: ReadonlySet<string> = new Set<string>([...RECORDING_FILES, ...SCREENSHOT_FILES]);

/** What an annotation hides, and the editor's working files: they never leave the Mac, and a server refuses them. */
export const NEVER_SENT: ReadonlySet<string> = new Set(["original.png", "annotations.json", "annotations.staged.json"]);

/** The files of `meta`'s kind, in the order they go. */
export function uploadPlan(meta: Pick<RecordingMeta, "kind">): readonly UploadFile[] {
  return meta.kind === "screenshot" ? SCREENSHOT_FILES : RECORDING_FILES;
}

/** The files that make an item readable by an agent: once they are on the server, it can be read by its ref. */
export const READABLE_AFTER: UploadFile = "meta.json";

/** Bytes per upload request. Small enough to resume cheaply on a flaky link, big enough to keep requests few. */
export const CHUNK_BYTES = 8 * 1024 * 1024;

/** The largest chunk a server takes in one request. */
export const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
