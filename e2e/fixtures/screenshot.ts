// The screenshot the daemon tests start from: an area of a browser window whose save had just failed, stored as the
// daemon stores it (apps/daemon/src/daemon/screenshots.ts). Its context is what the extension hands over for a
// screenshot: console errors and failed requests from before the picture, and no request that succeeded.
import { crc32, deflateSync } from "node:zlib";
import type { CapturedEvent, RecordingMeta } from "@tape/daemon/types";
import { EVENTS, SITE } from "./recording.ts";

export const WIDTH = 640;
export const HEIGHT = 400;

/** A PNG of one colour: enough for a page to load it and report its size. */
export function png(width: number, height: number, [r, g, b]: readonly [number, number, number] = [32, 96, 200]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** What a screenshot keeps of the recording fixture: the 404 image, the 500 and the two console errors. */
const CONTEXT = EVENTS.filter(
  ({ event }) => (event.kind === "network" && (event.status ?? 0) >= 400) || (event.kind === "console" && event.level === "error"),
);

/** How many rows the screenshot's page shows. */
export const CONTEXT_ROWS = CONTEXT.length;

/** The context with epoch times: the last event lands one second before the picture. */
export function context(capturedAtMs: number): CapturedEvent[] {
  const last = Math.max(...CONTEXT.map((c) => c.ms));
  return CONTEXT.map(({ ms, event }) => ({ ...event, t: capturedAtMs - 1000 - (last - ms) }) as CapturedEvent);
}

export function meta(id: string, capturedAtMs: number, title: string | undefined): RecordingMeta {
  const startedAtMs = context(capturedAtMs)[0]!.t;
  return {
    id,
    kind: "screenshot",
    ...(title && { title }),
    createdAt: new Date(capturedAtMs).toISOString(),
    startedAtMs,
    endedAtMs: capturedAtMs,
    durationMs: capturedAtMs - startedAtMs,
    status: "ready",
    screenshot: {
      width: WIDTH,
      height: HEIGHT,
      scale: 2,
      mode: "area",
      capturedAtMs,
      app: "Chromium",
      page: { url: `${SITE}/`, title: "Settings" },
      revision: 1,
    },
    sources: [{ id: "e2e", name: "Chromium", kind: "chromium" }],
    captureScope: "activeTab",
  };
}
