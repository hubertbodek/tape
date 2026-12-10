import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { findTool } from "../src/core/media.ts";
import type { CapturedEvent } from "../src/core/types.ts";

const FIXTURES = join(tmpdir(), "tape-test-fixtures");

/**
 * Builds `out` once: `make` writes a temp file that then takes the final name, so a reader never
 * copies a half-written video because `out` already exists. Vitest's global setup
 * (`test/fixtures.setup.ts`) builds the fixtures before any worker starts, so workers only read them.
 */
function cached(out: string, make: (tmp: string) => void): string {
  if (existsSync(out)) return out;
  const tmp = `${out}.${process.pid}.tmp${out.slice(out.lastIndexOf("."))}`;
  try {
    make(tmp);
    renameSync(tmp, out);
  } finally {
    rmSync(tmp, { force: true });
  }
  return out;
}

export const SPOKEN = "Kliknąłem przycisk zapisz i nic się nie stało. Serwer zwrócił błąd.";

/** True where macOS `say` can speak SPOKEN into the fixture: only then can a test check the transcript. */
export const HAS_SPEECH = existsSync("/usr/bin/say");

/**
 * A 6 s 1280×720 video with a moving test pattern and real Polish speech (macOS `say`), built once
 * per machine and cached in the temp dir. Without `say` (Linux CI) the audio is a tone of the same length.
 */
export function fixtureVideo(): string {
  mkdirSync(FIXTURES, { recursive: true });
  return cached(join(FIXTURES, HAS_SPEECH ? "speech-v1.mp4" : "tone-v1.mp4"), (out) => {
    const speech = join(FIXTURES, `speech.${process.pid}.aiff`);
    if (HAS_SPEECH) execFileSync("/usr/bin/say", ["-v", "Zosia", "-o", speech, SPOKEN]);
    const audio = HAS_SPEECH ? ["-i", speech] : ["-f", "lavfi", "-i", "sine=frequency=440:duration=5"];
    try {
      execFileSync(findTool("ffmpeg"), [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1280x720:rate=30:duration=6",
        ...audio,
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

/**
 * A mostly static 6 s 1280×720 screen: white, then a thin dark bar (a new line of text, 0.4% of the screen) from 2 s
 * and a second one from 4 s. Keyframes: 0, 2000 and 4000 ms.
 */
export function screenVideo(): string {
  mkdirSync(FIXTURES, { recursive: true });
  return cached(join(FIXTURES, "screen-v1.mp4"), (out) =>
    execFileSync(findTool("ffmpeg"), [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:size=1280x720:rate=30:duration=6",
      "-vf",
      "drawbox=x=40:y=100:w=300:h=12:color=black:t=fill:enable='gte(t,2)',drawbox=x=40:y=130:w=300:h=12:color=black:t=fill:enable='gte(t,4)'",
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

/**
 * A stand-in for `Tape --ocr` (TextRecognizer.swift) with the same output: one JSON entry per image, in order. The
 * sample number in each file name (f00003.jpg) picks how many lines of LINES are "on screen"; other names read
 * "Saved 3 invoices". Every call's arguments are appended to `<dir>/calls.log`.
 */
export const SCREEN_LINES = [
  "$ npm run dev",
  "Listening on :3000",
  "Error: connect ECONNREFUSED 127.0.0.1:5432",
  "Błąd zapisu faktury",
  "Retrying in 5s",
  "Connected",
];
export async function fakeOcrHelper(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tape-ocr-helper-"));
  const helper = join(dir, "Tape");
  writeFileSync(
    helper,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify(args) + "\\n");
if (args[0] !== "--ocr") process.exit(1);
const files = args.slice(args.indexOf("--") + 1);
const LINES = ${JSON.stringify(SCREEN_LINES)};
console.log(JSON.stringify(files.map((file) => {
  if (!fs.existsSync(file)) return { file, error: "could not decode image " + file };
  const n = /f(\\d+)\\.jpg$/.exec(path.basename(file));
  const lines = n ? LINES.slice(0, Number(n[1])) : ["Saved 3 invoices"];
  return { file, text: lines.join("\\n"), blocks: lines.map((text, i) => ({ text, box: { x: 0.03, y: 0.14 + i * 0.04, w: 0.4, h: 0.03 } })) };
})));
`,
  );
  chmodSync(helper, 0o755);
  return helper;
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

/** A real PNG of one colour, built in memory. */
export function solidPng(width: number, height: number, [r, g, b]: [number, number, number] = [32, 96, 200]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
