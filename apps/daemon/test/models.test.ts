import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHROME_WEB_STORE_ID, chromeWebStoreUrl } from "../src/core/extension.ts";
import { createModels, modelSpecs, type ModelSpec } from "../src/core/models.ts";
import { processRecording } from "../src/core/process.ts";
import { RecordingStore } from "../src/core/store.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { silentVideo, fixtureVideo } from "./helpers.ts";
import { copyFile } from "node:fs/promises";

const BODY = randomBytes(3 * 1024 * 1024 + 17);
const SHA = createHash("sha256").update(BODY).digest("hex");
const VAD_BODY = randomBytes(4096);
const VAD_SHA = createHash("sha256").update(VAD_BODY).digest("hex");

/** Serves /model.bin and /vad.bin with Range support; `cutAfter` drops the next whisper response after that many bytes. */
function fixture() {
  const ranges: (string | undefined)[] = [];
  let cutAfter: number | null = null;
  let stallAfter: number | null = null;
  let ignoreRange = false;
  let wrongStart = false;
  const server = createServer((req, res) => {
    const body = req.url === "/vad.bin" ? VAD_BODY : req.url === "/model.bin" ? BODY : null;
    if (!body) return res.writeHead(404).end();
    if (req.url === "/model.bin") ranges.push(req.headers.range);
    const m = !ignoreRange && req.headers.range?.match(/^bytes=(\d+)-$/);
    const start = m && !wrongStart ? Number(m[1]) : 0;
    if (start >= body.length) return res.writeHead(416, { "content-range": `bytes */${body.length}` }).end();
    const slice = body.subarray(start);
    res.writeHead(m ? 206 : 200, {
      "content-length": slice.length,
      ...(m ? { "content-range": `bytes ${start}-${body.length - 1}/${body.length}` } : {}),
    });
    if (req.url === "/model.bin" && cutAfter !== null) {
      const n = cutAfter;
      cutAfter = null;
      res.write(slice.subarray(0, n), () => setTimeout(() => res.destroy(), 20));
      return;
    }
    if (req.url === "/model.bin" && stallAfter !== null) {
      res.write(slice.subarray(0, stallAfter)); // and never finish
      stallAfter = null;
      return;
    }
    res.end(slice);
  });
  return {
    server,
    ranges,
    cut: (n: number) => (cutAfter = n),
    stall: (n: number) => (stallAfter = n),
    ignoreRange: () => (ignoreRange = true),
    wrongStart: () => (wrongStart = true),
    async listen() {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const a = server.address();
      return `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
    },
  };
}

let dir: string;
let fx: ReturnType<typeof fixture>;
let base: string;

function specs(over: Partial<Record<"whisper" | "vad", Partial<ModelSpec>>> = {}): ModelSpec[] {
  return [
    {
      id: "whisper",
      label: "W",
      file: "ggml-large-v3-turbo.bin",
      url: `${base}/model.bin`,
      sha256: SHA,
      required: true,
      ...over.whisper,
    },
    { id: "vad", label: "V", file: "ggml-silero-v5.1.2.bin", url: `${base}/vad.bin`, sha256: VAD_SHA, required: false, ...over.vad },
  ];
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tape-models-"));
  fx = fixture();
  base = await fx.listen();
});
afterEach(async () => {
  fx.server.close();
  await rm(dir, { recursive: true, force: true });
});

describe("model sources", () => {
  it("pins the Hugging Face URLs and SHA-256 values, and env overrides them", () => {
    const [w, v] = modelSpecs({});
    expect(w).toMatchObject({
      url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin",
      sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
      size: 1_624_555_275,
    });
    expect(v).toMatchObject({ sha256: "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf", size: 885_098 });
    const [w2] = modelSpecs({ TAPE_WHISPER_MODEL_URL: "http://127.0.0.1:1/m.bin", TAPE_WHISPER_MODEL_SHA256: "ABC" });
    expect(w2).toMatchObject({ url: "http://127.0.0.1:1/m.bin", sha256: "abc" });
    expect(w2!.size).toBeUndefined();
  });
});

describe("model download", () => {
  it("downloads every missing model with progress and verifies it", async () => {
    const seen: number[] = [];
    const models = createModels({
      dir,
      specs: specs(),
      inUse: () => null,
      onChange: (s) => seen.push(s[0]!.bytes),
    });
    expect((await models.states()).map((s) => s.status)).toEqual(["missing", "missing"]);
    await models.start();
    const states = await models.states();
    expect(states.map((s) => s.status)).toEqual(["present", "present"]);
    expect(states[0]).toMatchObject({ bytes: BODY.length, total: BODY.length, path: join(dir, "ggml-large-v3-turbo.bin") });
    expect((await readFile(join(dir, "ggml-large-v3-turbo.bin"))).equals(BODY)).toBe(true);
    expect(existsSync(join(dir, "ggml-large-v3-turbo.bin.part"))).toBe(false);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...seen)).toBe(BODY.length);
  });

  it("resumes an interrupted download from the partial file with a Range request", async () => {
    const models = createModels({ dir, specs: specs(), inUse: () => null });
    fx.cut(1024 * 1024);
    await models.start();
    let [w] = await models.states();
    expect(w).toMatchObject({ status: "failed" });
    expect(w!.error).toMatch(/interrupted/i);
    const partial = (await stat(join(dir, "ggml-large-v3-turbo.bin.part"))).size;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(BODY.length);
    expect(w!.bytes).toBe(partial);

    await models.start();
    [w] = await models.states();
    expect(w!.status).toBe("present");
    expect(fx.ranges).toEqual([undefined, `bytes=${partial}-`]);
    expect((await readFile(join(dir, "ggml-large-v3-turbo.bin"))).equals(BODY)).toBe(true);
  });

  it("reports a failed model as downloading as soon as a new try starts", async () => {
    const models = createModels({ dir, specs: specs(), inUse: () => null });
    fx.cut(1024 * 1024);
    await models.start();
    expect((await models.states())[0]).toMatchObject({ status: "failed" });

    // What the daemon answers Download with: the states right after start(), before any byte arrives.
    const job = models.start();
    const [w] = await models.states();
    expect(w).toMatchObject({ status: "downloading" });
    expect(w!.error).toBeUndefined();
    await job;
    expect((await models.states())[0]!.status).toBe("present");
  });

  it("starts over when the server ignores Range", async () => {
    const models = createModels({ dir, specs: specs(), inUse: () => null });
    fx.cut(500_000);
    await models.start();
    fx.ignoreRange();
    await models.start();
    expect((await models.states())[0]!.status).toBe("present");
    expect((await readFile(join(dir, "ggml-large-v3-turbo.bin"))).equals(BODY)).toBe(true);
  });

  it("never appends a 206 that starts at another byte; the next try starts over", async () => {
    const models = createModels({ dir, specs: specs(), inUse: () => null });
    fx.cut(500_000);
    await models.start();
    fx.wrongStart();
    await models.start();
    const [w] = await models.states();
    expect(w).toMatchObject({ status: "failed", bytes: 0 });
    expect(w!.error).toMatch(/another byte/);
    expect(existsSync(join(dir, "ggml-large-v3-turbo.bin.part"))).toBe(false);
  });

  it("rejects a file whose SHA-256 does not match and deletes it", async () => {
    const models = createModels({ dir, specs: specs({ whisper: { sha256: "0".repeat(64) } }), inUse: () => null });
    await models.start();
    const [w, v] = await models.states();
    expect(w).toMatchObject({ status: "failed", bytes: 0 });
    expect(w!.error).toMatch(/checksum mismatch/);
    expect(existsSync(join(dir, "ggml-large-v3-turbo.bin"))).toBe(false);
    expect(existsSync(join(dir, "ggml-large-v3-turbo.bin.part"))).toBe(false);
    expect(v!.status).toBe("present"); // the other model still downloads
  });

  it("reports a write error (read-only folder) as a failed download instead of crashing", async () => {
    const ro = join(dir, "ro");
    await mkdir(ro, { mode: 0o500 });
    const models = createModels({ dir: ro, specs: specs(), inUse: () => null });
    await models.start();
    const [w] = await models.states();
    expect(w!.status).toBe("failed");
    expect(w!.error).toMatch(/EACCES/);
    await chmod(ro, 0o700);
  });

  it("reports a model found elsewhere (TAPE_WHISPER_MODEL, the default home) as present without downloading", async () => {
    const models = createModels({ dir, specs: specs(), inUse: (id) => (id === "whisper" ? "/elsewhere/model.bin" : null) });
    const [w] = await models.states();
    expect(w).toMatchObject({ status: "present", path: "/elsewhere/model.bin" });
    expect(models.path("whisper")).toBe("/elsewhere/model.bin");
    // An explicit override wins over a downloaded copy, for the report and for transcription alike.
    await writeFile(join(dir, "ggml-large-v3-turbo.bin"), "x");
    expect(models.path("whisper")).toBe("/elsewhere/model.bin");
    expect((await models.states())[0]!.path).toBe("/elsewhere/model.bin");
  });
});

describe("transcription waits for the model", () => {
  it("marks the transcript waiting when the model is missing, and the daemon transcribes after the download", async () => {
    const home = await mkdtemp(join(tmpdir(), "tape-home-"));
    const store = new RecordingStore(home);
    const meta = await store.create({ startedAtMs: Date.now() });
    await copyFile(fixtureVideo(), store.file(meta.id, "video.mp4"));
    const done = await processRecording(store, meta.id, { model: () => join(home, "nope.bin") });
    expect(done.status).toBe("ready");
    expect(done.transcript?.status).toBe("waiting");

    // A silent video never waits: there is nothing to transcribe.
    const silent = await store.create({ startedAtMs: Date.now() });
    await copyFile(silentVideo(), store.file(silent.id, "video.mp4"));
    expect((await processRecording(store, silent.id, { model: () => join(home, "nope.bin") })).transcript?.status).toBe("none");

    // The fixture "model" is not a real whisper model, so transcription then fails; what matters is that it ran.
    const daemon: Daemon = await startDaemon({
      store,
      port: 0,
      log: () => {},
      flushMs: 0,
      extensionHash: "test",
      models: { specs: specs(), inUse: () => null },
    });
    try {
      const res = await fetch(`${daemon.url}/api/models/download`, { method: "POST" });
      expect(res.status).toBe(202);
      // No budget: the download and the pass after it can outlast any fixed one on a loaded runner, and the
      // test's timeout ends a wait for a transcription that never starts.
      let m = await store.readMeta(meta.id);
      while (m.transcript?.status === "waiting") {
        await new Promise((r) => setTimeout(r, 50));
        m = await store.readMeta(meta.id);
      }
      expect(m.transcript?.status).not.toBe("waiting");
      await daemon.processed(meta.id);
      const report = (await (await fetch(`${daemon.url}/api/setup`)).json()) as { models: { status: string }[] };
      expect(report.models.map((s) => s.status)).toEqual(["present", "present"]);
    } finally {
      await daemon.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("waiting transcripts at startup", () => {
  it("transcribes recordings left waiting when the daemon starts with the model on disk", async () => {
    const home = await mkdtemp(join(tmpdir(), "tape-home-"));
    const store = new RecordingStore(home);
    const meta = await store.create({ startedAtMs: Date.now() });
    await copyFile(fixtureVideo(), store.file(meta.id, "video.mp4"));
    await processRecording(store, meta.id, { model: () => join(home, "nope.bin") });
    expect((await store.readMeta(meta.id)).transcript?.status).toBe("waiting");
    const daemon = await startDaemon({
      store,
      port: 0,
      log: () => {},
      extensionHash: "test",
      models: { specs: specs(), inUse: (id) => (id === "whisper" ? fixtureVideo() : null) }, // any existing file stands in
    });
    try {
      const done = await daemon.processed(meta.id);
      expect(done.transcript?.status).not.toBe("waiting");
    } finally {
      await daemon.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("GET /api/setup", () => {
  let daemon: Daemon;
  let home: string;
  beforeEach(async () => {
    delete process.env.TAPE_CHROME_WEB_STORE_ID;
    home = await mkdtemp(join(tmpdir(), "tape-home-"));
    daemon = await startDaemon({
      store: new RecordingStore(home),
      port: 0,
      log: () => {},
      extensionHash: "test",
      models: { specs: specs(), inUse: () => null },
    });
  });
  afterEach(async () => {
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });

  it("reports models, the extension folder, tools and the daemon", async () => {
    const expectedStoreUrl = chromeWebStoreUrl(CHROME_WEB_STORE_ID);
    // daemon/main.ts copies the extension before listening; a daemon without that copy reports no folder.
    let report = (await (await fetch(`${daemon.url}/api/setup`)).json()) as Record<string, any>;
    expect(report.extension).toEqual({ connected: [], folder: null, storeUrl: expectedStoreUrl });
    await mkdir(join(home, "extension"));
    report = (await (await fetch(`${daemon.url}/api/setup`)).json()) as Record<string, any>;
    expect(report.models.map((m: { id: string; status: string }) => [m.id, m.status])).toEqual([
      ["whisper", "missing"],
      ["vad", "missing"],
    ]);
    expect(report.downloading).toBe(false);
    expect(report.extension).toEqual({ connected: [], folder: join(home, "extension"), storeUrl: expectedStoreUrl });
    expect(report.tools.map((t: { name: string }) => t.name)).toEqual(["ffmpeg", "ffprobe", "whisper-cli"]);
    expect(report.daemon).toMatchObject({ url: daemon.url, home });
  });

  it("serves the setup and doctor pages", async () => {
    for (const p of ["/setup", "/doctor"]) expect((await fetch(`${daemon.url}${p}`)).status).toBe(200);
  });

  it("pauses a running download, keeps the partial file and resumes from it", async () => {
    fx.stall(1024 * 1024);
    await fetch(`${daemon.url}/api/models/download`, { method: "POST" });
    const part = join(home, "models", "ggml-large-v3-turbo.bin.part");
    // Until the first megabyte is on disk, with no budget (the test's timeout ends a download that never starts).
    while (!(existsSync(part) && (await stat(part)).size === 1024 * 1024)) await new Promise((r) => setTimeout(r, 20));
    const res = await fetch(`${daemon.url}/api/models/download`, { method: "DELETE" });
    expect(res.status).toBe(200);
    const [w] = (await res.json()) as { status: string; error?: string; bytes: number }[];
    expect(w).toMatchObject({ status: "failed", error: "Paused", bytes: 1024 * 1024 });
    fx.server.closeAllConnections();

    await fetch(`${daemon.url}/api/models/download`, { method: "POST" });
    let report: { models: { status: string }[]; downloading: boolean };
    do {
      await new Promise((r) => setTimeout(r, 50));
      report = (await (await fetch(`${daemon.url}/api/setup`)).json()) as typeof report;
    } while (report.downloading);
    expect(report.models[0]!.status).toBe("present");
    expect(fx.ranges.at(-1)).toBe(`bytes=${1024 * 1024}-`);
  });
});
