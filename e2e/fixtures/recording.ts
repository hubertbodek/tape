// The recording every daemon test starts from: what the verify-tape journey records through the real extension
// (a settings form whose save fails with a 500), stored as the daemon stores it. video.mp4 is a 30 s 640x360 test
// pattern with a quiet tone, so the player has sound to mute; poster.jpg is a frame of it.
import type { CapturedEvent, RecordingMeta, TranscriptSegment } from "@tape/daemon/types";

export const DURATION_MS = 30_000;
export const SITE = "http://127.0.0.1:5199";

/** An event without its time, for each kind. */
type Untimed<E = CapturedEvent> = E extends CapturedEvent ? Omit<E, "t"> : never;

/** Events at their offset in the video (ms). The store keeps epoch ms; the seeder adds the recording's start. */
export const EVENTS: Array<{ ms: number; event: Untimed }> = [
  { ms: 300, event: { kind: "tab", url: `${SITE}/`, title: "Settings", initial: true } },
  { ms: 900, event: { kind: "navigation", url: `${SITE}/`, transition: "reload" } },
  {
    ms: 950,
    event: {
      kind: "network",
      requestId: "1",
      method: "GET",
      url: `${SITE}/`,
      resourceType: "document",
      status: 200,
      statusText: "OK",
      durationMs: 12,
      mimeType: "text/html",
    },
  },
  {
    ms: 1200,
    event: {
      kind: "network",
      requestId: "2",
      method: "GET",
      url: `${SITE}/api/me`,
      resourceType: "xhr",
      status: 200,
      statusText: "OK",
      durationMs: 31,
      responseBody: '{"id":7,"name":"Ada"}',
      mimeType: "application/json",
    },
  },
  {
    ms: 1300,
    event: {
      kind: "network",
      requestId: "3",
      method: "GET",
      url: `${SITE}/missing.png`,
      resourceType: "image",
      status: 404,
      statusText: "Not Found",
      durationMs: 4,
    },
  },
  { ms: 4000, event: { kind: "input", selector: "input[name=email]", value: "ada@example.com", tag: "input" } },
  { ms: 5500, event: { kind: "input", selector: "input[name=pw]", value: "••••••••", tag: "input" } },
  {
    ms: 7000,
    event: { kind: "click", selector: 'button[data-testid="save-button"]', text: "Save changes", tag: "button", x: 412, y: 318 },
  },
  {
    ms: 7050,
    event: {
      kind: "network",
      requestId: "4",
      method: "POST",
      url: `${SITE}/api/save`,
      resourceType: "fetch",
      status: 500,
      statusText: "Internal Server Error",
      durationMs: 210,
      requestHeaders: { "content-type": "application/json", authorization: "[redacted]" },
      requestBody: '{"theme":"dark"}',
      responseBody: '{"error":"db timeout"}',
      mimeType: "application/json",
    },
  },
  { ms: 7300, event: { kind: "console", level: "error", message: "Save failed: db timeout", origin: "console" } },
  {
    ms: 7400,
    event: {
      kind: "console",
      level: "error",
      message: "Uncaught Error: Boom after save",
      origin: "exception",
      stack: "Error: Boom after save\n    at save (app.js:12:9)",
    },
  },
  { ms: 12_000, event: { kind: "tab", url: `${SITE}/?tab=other`, title: "Other tab" } },
  { ms: 14_000, event: { kind: "tab", url: `${SITE}/`, title: "Settings" } },
];

/** The voiceover, spoken around 0:01–0:03 as in the journey's clip. */
export const TRANSCRIPT: TranscriptSegment[] = [
  { startMs: 600, endMs: 3400, text: "When I press save, the settings page fails with a timeout." },
  { startMs: 8000, endMs: 10_500, text: "The console shows the error right after." },
];

export function meta(id: string, startedAtMs: number, title: string | undefined): RecordingMeta {
  return {
    id,
    ...(title && { title }),
    createdAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
    endedAtMs: startedAtMs + DURATION_MS,
    durationMs: DURATION_MS,
    status: "ready",
    video: { file: "video.mp4", width: 640, height: 360, hasAudio: true },
    transcript: { status: "done", language: "en", model: "ggml-large-v3-turbo" },
    sources: [{ id: "e2e", name: "Chromium", kind: "chromium" }],
    captureScope: "activeTab",
  };
}
