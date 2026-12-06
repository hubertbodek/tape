import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTool } from "../src/core/media.ts";
import type { CapturedEvent } from "../src/core/types.ts";

const FIXTURES = join(tmpdir(), "tape-test-fixtures");
const LOCK_STALE_MS = 120_000;
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP, 0, 0, ms);
}

/**
 * Builds `out` once across concurrent test workers: one worker takes an atomic lock directory and
 * publishes via temp file + rename, while sibling workers wait for the finished file instead of
 * encoding a duplicate copy in parallel.
 */
function cached(out: string, make: (tmp: string) => void): string {
  if (existsSync(out)) return out;
  const lock = `${out}.lock`;
  while (!existsSync(out)) {
    try {
      mkdirSync(lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(50);
      continue;
    }
    const tmp = `${out}.${process.pid}.tmp${out.slice(out.lastIndexOf("."))}`;
    try {
      if (!existsSync(out)) {
        make(tmp);
        renameSync(tmp, out);
      }
    } finally {
      rmSync(tmp, { force: true });
      rmSync(lock, { recursive: true, force: true });
    }
    return out;
  }
  return out;
}

export const SPOKEN = "Kliknąłem przycisk zapisz i nic się nie stało. Serwer zwrócił błąd.";

/**
 * A 6 s 1280×720 video with a moving test pattern and real Polish speech (macOS `say`),
 * built once per machine and cached in the temp dir.
 */
export function fixtureVideo(): string {
  mkdirSync(FIXTURES, { recursive: true });
  return cached(join(FIXTURES, "speech-v1.mp4"), (out) => {
    const speech = join(FIXTURES, `speech.${process.pid}.aiff`);
    execFileSync("say", ["-v", "Zosia", "-o", speech, SPOKEN]);
    try {
      execFileSync(findTool("ffmpeg"), [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1280x720:rate=30:duration=6",
        "-i",
        speech,
        "-filter_complex",
        "[1:a]adelay=500|500,apad[a]",
        "-map",
        "0:v",
        "-map",
        "[a]",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        out,
      ]);
    } finally {
      rmSync(speech, { force: true });
    }
  });
}

export function silentVideo(): string {
  mkdirSync(FIXTURES, { recursive: true });
  return cached(join(FIXTURES, "silent-v1.mp4"), (out) =>
    execFileSync(findTool("ffmpeg"), [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1920x1080:rate=30:duration=4",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      out,
    ]),
  );
}

export async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "tape-home-"));
}

/** Width and height from a JPEG's SOF marker. */
export function jpegSize(buf: Buffer): { width: number; height: number } {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new Error("not a JPEG");
    const marker = buf[i + 1]!;
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  throw new Error("no SOF marker");
}

export function sampleEvents(start: number): CapturedEvent[] {
  return [
    { kind: "navigation", t: start + 200, url: "http://localhost:3000/settings", tabId: 1 },
    {
      kind: "click",
      t: start + 1500,
      selector: "button#save",
      text: "Save",
      tag: "button",
      x: 400,
      y: 300,
      tabId: 1,
      pageUrl: "http://localhost:3000/settings",
    },
    {
      kind: "network",
      t: start + 1600,
      requestId: "r1",
      method: "POST",
      url: "http://localhost:3000/api/settings",
      resourceType: "fetch",
      status: 500,
      statusText: "Internal Server Error",
      durationMs: 42,
      requestHeaders: { "content-type": "application/json" },
      requestBody: '{"theme":"dark"}',
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"error":"db timeout"}',
      mimeType: "application/json",
    },
    {
      kind: "console",
      t: start + 1700,
      level: "error",
      message: "Save failed: db timeout",
      stack: "Error: Save failed\n    at save (app.js:10:5)",
      origin: "console",
    },
    {
      kind: "network",
      t: start + 2000,
      requestId: "r2",
      method: "GET",
      url: "http://localhost:3000/api/me",
      resourceType: "fetch",
      status: 200,
      durationMs: 12,
      responseBody: '{"id":1}',
      mimeType: "application/json",
    },
    {
      kind: "network",
      t: start + 2500,
      requestId: "r3",
      method: "GET",
      url: "http://localhost:3000/api/me",
      resourceType: "fetch",
      status: 200,
      durationMs: 11,
      responseBody: '{"id":1}',
      mimeType: "application/json",
    },
    {
      kind: "network",
      t: start + 2600,
      requestId: "r4",
      method: "GET",
      url: "http://localhost:3000/logo.png",
      resourceType: "image",
      status: 200,
      durationMs: 5,
    },
    { kind: "console", t: start + 2700, level: "log", message: "rendered settings" },
    { kind: "input", t: start + 3000, selector: "input[name=email]", value: "a@b.co", tag: "input" },
    // Before the recording window: must be dropped.
    { kind: "console", t: start - 10_000, level: "error", message: "old noise" },
  ];
}
