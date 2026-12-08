// The whisper models Tape transcribes with, and their download: progress, resume after an interruption
// (HTTP Range on a .part file) and a SHA-256 check before the file takes its final name.
// Recording works without them; only transcription waits for the whisper model.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { DEFAULT_MODEL, modelPath, VAD_MODEL, vadModelPath } from "./transcribe.ts";
import type { ModelId, ModelState, ModelStatus } from "./types.ts";

export type { ModelId, ModelState, ModelStatus };

export interface ModelSpec {
  id: ModelId;
  label: string;
  file: string;
  url: string;
  sha256: string;
  /** Bytes, for the UI before a download starts. Unknown when the URL is overridden. */
  size?: number;
  /** Transcription needs it; the VAD model only sharpens timestamps. */
  required: boolean;
}

/**
 * Pinned sources. The SHA-256 values match Hugging Face's LFS ids for these files (x-linked-etag),
 * cross-checked against copies downloaded earlier. scripts/install.sh pins the same values.
 */
const PINNED: Record<ModelId, ModelSpec> = {
  whisper: {
    id: "whisper",
    label: "Whisper large-v3-turbo",
    file: DEFAULT_MODEL,
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin",
    sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
    size: 1_624_555_275,
    required: true,
  },
  vad: {
    id: "vad",
    label: "Silero VAD v5.1.2",
    file: VAD_MODEL,
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin",
    sha256: "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf",
    size: 885_098,
    required: false,
  },
};

/**
 * The pinned sources, with TAPE_WHISPER_MODEL_URL / TAPE_VAD_MODEL_URL (a mirror, or a local fixture in
 * tests) and TAPE_WHISPER_MODEL_SHA256 / TAPE_VAD_MODEL_SHA256 applied.
 */
export function modelSpecs(env: NodeJS.ProcessEnv = process.env): ModelSpec[] {
  return (Object.keys(PINNED) as ModelId[]).map((id) => {
    const key = id === "whisper" ? "TAPE_WHISPER_MODEL" : "TAPE_VAD_MODEL";
    const url = env[`${key}_URL`];
    const sha256 = env[`${key}_SHA256`];
    const spec = { ...PINNED[id] };
    if (url) {
      spec.url = url;
      delete spec.size;
    }
    if (sha256) spec.sha256 = sha256.toLowerCase();
    return spec;
  });
}

export interface ModelsOptions {
  /** Downloads land in <dir>/<file>. */
  dir: string;
  specs?: ModelSpec[];
  /** The file transcription would read for this model, if it exists elsewhere (TAPE_WHISPER_MODEL, the default home). */
  inUse?: (id: ModelId) => string | null;
  onChange?: (states: ModelState[]) => void;
  fetch?: typeof fetch;
}

function defaultInUse(id: ModelId): string | null {
  const p = id === "whisper" ? modelPath() : vadModelPath();
  return p && existsSync(p) ? p : null;
}

async function sha256(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

async function size(file: string): Promise<number> {
  return stat(file).then(
    (s) => s.size,
    () => 0,
  );
}

export function createModels(opts: ModelsOptions) {
  const specs = opts.specs ?? modelSpecs();
  const inUse = opts.inUse ?? defaultInUse;
  const doFetch = opts.fetch ?? fetch;
  const live = new Map<ModelId, { status: ModelStatus; bytes: number; total?: number; error?: string }>();
  let job: Promise<void> | null = null;
  let abort: AbortController | null = null;
  let lastNotify = 0;
  /** notify() calls made, and the newest one broadcast: an older snapshot that finishes later is dropped. */
  let notifies = 0;
  let sent = 0;

  const dest = (s: ModelSpec) => join(opts.dir, s.file);
  const part = (s: ModelSpec) => `${dest(s)}.part`;

  // What transcription reads wins (an explicit TAPE_WHISPER_MODEL over a downloaded copy), as in path().
  const foundAt = (s: ModelSpec) => inUse(s.id) ?? (existsSync(dest(s)) ? dest(s) : null);

  async function state(s: ModelSpec): Promise<ModelState> {
    const base = { id: s.id, label: s.label, file: s.file, required: s.required };
    const found = foundAt(s);
    const l = live.get(s.id);
    if (found && l?.status !== "downloading" && l?.status !== "verifying") {
      return { ...base, status: "present", path: found, bytes: await size(found), total: await size(found) };
    }
    if (l) return { ...base, path: dest(s), ...l, total: l.total ?? s.size };
    return { ...base, status: "missing", path: dest(s), bytes: await size(part(s)), total: s.size };
  }

  async function states(): Promise<ModelState[]> {
    return Promise.all(specs.map(state));
  }

  async function notify(force = false) {
    const now = Date.now();
    if (!opts.onChange || (!force && now - lastNotify < 250)) return;
    lastNotify = now;
    const n = ++notifies;
    const snapshot = await states();
    if (n < sent) return;
    sent = n;
    opts.onChange(snapshot);
  }

  async function download(s: ModelSpec, signal: AbortSignal) {
    await mkdir(opts.dir, { recursive: true });
    const tmp = part(s);
    let have = await size(tmp);
    const set = (patch: Partial<{ status: ModelStatus; bytes: number; total?: number; error?: string }>) =>
      live.set(s.id, { ...(live.get(s.id) ?? { status: "downloading", bytes: have }), ...patch });
    set({ status: "downloading", bytes: have, error: undefined });
    await notify(true);

    const res = await doFetch(s.url, { headers: have ? { range: `bytes=${have}-` } : {}, signal, redirect: "follow" });
    const range = res.headers.get("content-range")?.match(/^bytes (?:(\d+)-\d+|\*)\/(\d+)$/);
    const restart = async (why: string) => {
      await res.body?.cancel();
      await rm(tmp, { force: true });
      throw Object.assign(new Error(`${why}; the next try starts over`), { restart: true });
    };
    if (res.status === 416 && have) {
      // Nothing left to fetch, if the partial file already has every byte.
      if (Number(range?.[2]) !== have) await restart(`the server refused to resume at byte ${have}`);
      await res.body?.cancel();
    } else if (res.ok && res.body) {
      const resumed = res.status === 206;
      if (resumed && Number(range?.[1]) !== have) await restart(`the server resumed at another byte than ${have}`);
      if (!resumed) have = 0; // the server ignored Range: start over
      const length = Number(res.headers.get("content-length")) || undefined;
      const fromRange = Number(res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1]) || undefined;
      const total = fromRange ?? (length !== undefined ? have + length : s.size);
      set({ bytes: have, total });
      const count = new Transform({
        transform(chunk: Buffer, _enc, done) {
          have += chunk.length;
          set({ bytes: have });
          void notify();
          done(null, chunk);
        },
      });
      // pipeline surfaces a write error (a full disk) as a rejection instead of an uncaught 'error'.
      await pipeline(Readable.fromWeb(res.body as ReadableStream), count, createWriteStream(tmp, { flags: resumed ? "a" : "w" }), {
        signal,
      });
      if (total !== undefined && have < total) throw new Error(`the connection closed after ${have} of ${total} bytes`);
    } else {
      await res.body?.cancel();
      throw new Error(`${s.url} answered HTTP ${res.status}`);
    }

    set({ status: "verifying" });
    await notify(true);
    const got = await sha256(tmp);
    if (got !== s.sha256) {
      // A corrupt file must not be resumed; the next try starts from zero.
      await rm(tmp, { force: true });
      throw Object.assign(new Error(`checksum mismatch: got ${got}, expected ${s.sha256}`), { restart: true });
    }
    await rename(tmp, dest(s));
    live.delete(s.id);
  }

  async function run(signal: AbortSignal) {
    for (const s of specs) {
      if (foundAt(s)) {
        live.delete(s.id);
        continue;
      }
      try {
        await download(s, signal);
      } catch (err) {
        const bytes = await size(part(s));
        const message = signal.aborted
          ? "Paused"
          : (err as { restart?: boolean }).restart
            ? (err as Error).message
            : `Download interrupted: ${(err as Error).message === "terminated" ? "the connection dropped" : (err as Error).message}`;
        live.set(s.id, { ...(live.get(s.id) ?? { bytes }), status: "failed", bytes, error: message });
        if (signal.aborted) break;
      }
      await notify(true);
    }
  }

  return {
    specs,
    states,
    /** The file transcription should read for `id`: the one in use (an explicit override first), else the download target. */
    path(id: ModelId): string {
      const s = specs.find((x) => x.id === id)!;
      return inUse(id) ?? dest(s);
    },
    downloading: () => job !== null,
    /** Downloads every missing model, one after another; resumes partial files. Returns at once. */
    start(): Promise<void> {
      if (job) return job;
      // A failed model is tried again: say so now, so the answer to Download is not the last try's failure.
      for (const s of specs) {
        const l = live.get(s.id);
        if (l?.status === "failed") live.set(s.id, { ...l, status: "downloading", error: undefined });
      }
      abort = new AbortController();
      job = run(abort.signal).finally(() => {
        job = null;
        abort = null;
        void notify(true);
      });
      return job;
    },
    /** Stops the running download; the partial file stays for the next start. */
    async pause(): Promise<void> {
      abort?.abort();
      await job;
    },
  };
}

export type Models = ReturnType<typeof createModels>;
