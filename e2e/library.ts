// A Tape library for one isolated daemon: its own TAPE_HOME and HOME in a temp folder, the setup finished (the
// models and tools exist, as stand-ins), and a function that adds a ready recording. Tests add their own
// recordings, so no test reads another's renames.
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineService } from "e2e";
import { EVENTS, TRANSCRIPT, meta } from "./fixtures/recording.ts";
import * as shot from "./fixtures/screenshot.ts";

const FIXTURE = join(import.meta.dirname, "fixtures/recording");

export interface Library {
  readonly home: string;
  /** The env the daemon starts with, besides the port. */
  readonly env: Record<string, string>;
  /** Adds a ready recording (the fixture) and returns its id. */
  add(options?: { title?: string }): Promise<string>;
  /** Adds a ready screenshot with its browser context (fixtures/screenshot.ts) and returns its id. */
  addScreenshot(options?: { title?: string }): Promise<string>;
}

/** A recording id as the daemon makes them: 10 base36 characters. */
const newId = () => Array.from(randomBytes(10), (b) => (b % 36).toString(36)).join("");

/** Makes a library in a temp folder. Each title in `seed` becomes a ready recording. `dispose` deletes it all. */
export async function makeLibrary(seed: readonly (string | undefined)[] = []): Promise<Library & { dispose(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "tape-e2e-"));
  const home = join(root, "home");
  const fakeHome = join(root, "fake-home");
  const bin = join(root, "bin");
  await Promise.all([mkdir(join(home, "recordings"), { recursive: true }), mkdir(fakeHome), mkdir(bin)]);
  // Setup is done: the daemon only checks that these exist. Nothing runs them, since every recording is ready.
  const whisper = join(root, "ggml-large-v3-turbo.bin");
  const vad = join(root, "ggml-silero-v5.1.2.bin");
  await Promise.all([writeFile(whisper, ""), writeFile(vad, "")]);
  for (const tool of ["ffmpeg", "ffprobe", "whisper-cli"]) {
    await writeFile(join(bin, tool), "#!/bin/sh\nexit 1\n");
    await chmod(join(bin, tool), 0o755);
  }
  // Keep everything: no retention pass, and no notice about it on the library.
  await writeFile(join(home, "settings.json"), JSON.stringify({ retentionDays: null, noticeDismissed: true }));

  // Each recording starts a millisecond or more after the one added before it, so newest-first order is the order of adding.
  let lastStartMs = 0;
  const add = async ({ title }: { title?: string } = {}) => {
    const id = newId();
    const dir = join(home, "recordings", id);
    await mkdir(dir);
    const startedAtMs = (lastStartMs = Math.max(Date.now() - 60_000, lastStartMs + 1));
    await Promise.all([
      copyFile(join(FIXTURE, "video.mp4"), join(dir, "video.mp4")),
      copyFile(join(FIXTURE, "poster.jpg"), join(dir, "poster.jpg")),
      writeFile(
        join(dir, "events.jsonl"),
        EVENTS.map(({ ms, event }) => `${JSON.stringify({ ...event, t: startedAtMs + ms })}\n`).join(""),
      ),
      writeFile(join(dir, "transcript.json"), JSON.stringify(TRANSCRIPT)),
    ]);
    // meta.json last: the daemon lists a recording once its meta exists.
    await writeFile(join(dir, "meta.json"), JSON.stringify(meta(id, startedAtMs, title), null, 2));
    return id;
  };

  const addScreenshot = async ({ title }: { title?: string } = {}) => {
    const id = newId();
    const dir = join(home, "recordings", id);
    await mkdir(dir);
    // Taken now, so it is the newest item.
    const capturedAtMs = (lastStartMs = Math.max(Date.now(), lastStartMs + 1));
    const picture = shot.png(shot.WIDTH, shot.HEIGHT);
    await Promise.all([
      writeFile(join(dir, "original.png"), picture),
      writeFile(join(dir, "image.png"), picture),
      writeFile(
        join(dir, "events.jsonl"),
        shot
          .context(capturedAtMs)
          .map((event) => `${JSON.stringify(event)}\n`)
          .join(""),
      ),
    ]);
    await writeFile(join(dir, "meta.json"), JSON.stringify(shot.meta(id, capturedAtMs, title), null, 2));
    return id;
  };

  const value: Library = {
    home,
    env: {
      HOME: fakeHome,
      TAPE_HOME: home,
      TAPE_WHISPER_MODEL: whisper,
      TAPE_VAD_MODEL: vad,
      TAPE_FFMPEG: join(bin, "ffmpeg"),
      TAPE_FFPROBE: join(bin, "ffprobe"),
      TAPE_WHISPER: join(bin, "whisper-cli"),
      // Dictation never starts a whisper-server that happens to be installed here (Homebrew's whisper.cpp has one).
      TAPE_WHISPER_SERVER: "off",
      // Titles stay deterministic: no Ollama, whatever runs on this machine, and no Apple FoundationModels from a
      // Tape built in this checkout (apps/macos/.build) on macOS 26. A helper path that does not exist turns it off.
      TAPE_OLLAMA_URL: "http://127.0.0.1:1",
      TAPE_TITLE_HELPER: join(root, "no-title-helper"),
    },
    add,
    addScreenshot,
  };
  for (const title of seed) await add({ title });
  return {
    ...value,
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

/** A library service. Each title in `seed` becomes a ready recording before the daemon starts. */
export const libraryWith = (seed: readonly (string | undefined)[] = []) =>
  defineService({
    async *start() {
      const { dispose, ...value } = await makeLibrary(seed);
      yield value;
      await dispose();
    },
  });

/** An empty library: each test adds its own recordings. */
export const library = libraryWith();
