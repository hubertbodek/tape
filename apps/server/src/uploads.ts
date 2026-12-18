// Resumable, chunked uploads from the Mac (daemon/remote.ts sends them).
//
//   GET /api/uploads/<id>/<name>                         → { received, total?, sha256? }: what a resume starts from
//   PUT /api/uploads/<id>/<name>?offset=N                body: the next bytes
//       x-tape-total: <file size>   x-tape-sha256: <hex digest of the whole file>
//
// A chunk at offset 0 starts the file again; any other offset must be exactly what has arrived, and belong to the same
// file (size and digest), or the server answers 409 with what it has. The bytes land in `.<name>.part`; the last chunk
// checks the digest and renames the part into place, so a reader never sees half a file and a replaced image.png
// swaps whole.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ID_RE } from "../../daemon/src/core/refs.ts";
import type { RecordingMeta } from "../../daemon/src/core/types.ts";
import { MAX_CHUNK_BYTES, NEVER_SENT, UPLOAD_FILES } from "../../daemon/src/core/upload.ts";
import type { ServerStore } from "./store.ts";

/** The largest file the server takes: a long 4K screen recording. */
const MAX_FILE_BYTES = 64 * 1024 ** 3;
/** Files other than the video and the pictures are text an agent reads whole. */
const MAX_TEXT_BYTES = 512 * 1024 * 1024;

export const httpError = (status: number, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { status, extra });

interface PartInfo {
  total: number;
  sha256: string;
}

export interface UploadStatus {
  received: number;
  total?: number;
  sha256?: string;
}

export function createUploads(store: ServerStore) {
  /** One request at a time per file, and one meta change at a time per recording. */
  const locks = new Map<string, Promise<unknown>>();
  function locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(run, run);
    const settled = next.catch(() => {});
    locks.set(key, settled);
    void settled.then(() => locks.get(key) === settled && locks.delete(key));
    return next;
  }

  function check(id: string, name: string) {
    if (!ID_RE.test(id)) throw httpError(400, `invalid recording id: ${id}`);
    if (NEVER_SENT.has(name)) throw httpError(403, `${name} never leaves the Mac`);
    if (!UPLOAD_FILES.has(name)) throw httpError(404, `not a file Tape sends: ${name}`);
  }

  const part = (id: string, name: string) => store.file(id, `.${name}.part`);
  const partInfo = (id: string, name: string) => store.file(id, `.${name}.part.json`);

  async function readPartInfo(id: string, name: string): Promise<PartInfo | null> {
    try {
      return JSON.parse(await readFile(partInfo(id, name), "utf8")) as PartInfo;
    } catch {
      return null;
    }
  }

  const sizeOf = (file: string) =>
    stat(file).then(
      (s) => s.size,
      () => null,
    );

  async function status(id: string, name: string): Promise<UploadStatus> {
    check(id, name);
    const info = await readPartInfo(id, name);
    const received = await sizeOf(part(id, name));
    if (!info || received === null) return { received: 0 };
    return { received, total: info.total, sha256: info.sha256 };
  }

  async function digest(file: string): Promise<string> {
    const hash = createHash("sha256");
    await pipeline(createReadStream(file), hash);
    return hash.digest("hex");
  }

  /** The Mac's meta, as the server keeps it: no Mac number, and what of the video has arrived. */
  async function putMeta(id: string, raw: Buffer) {
    let meta: RecordingMeta;
    try {
      meta = JSON.parse(raw.toString("utf8")) as RecordingMeta;
    } catch {
      throw httpError(400, "meta.json is not JSON");
    }
    if (!meta || typeof meta !== "object" || meta.id !== id) throw httpError(400, "meta.json names another recording");
    if (typeof meta.startedAtMs !== "number" || typeof meta.createdAt !== "string") throw httpError(400, "meta.json is not a Tape meta");
    delete meta.number;
    delete meta.delivery;
    if (meta.kind !== "screenshot") meta.delivery = await videoDelivery(id);
    await store.writeMeta(meta);
  }

  async function videoDelivery(id: string): Promise<NonNullable<RecordingMeta["delivery"]>> {
    if ((await sizeOf(store.file(id, "video.mp4"))) !== null) return { video: "available" };
    const info = await readPartInfo(id, "video.mp4");
    const received = (await sizeOf(part(id, "video.mp4"))) ?? 0;
    return info ? { video: "pending", received, total: info.total } : { video: "pending" };
  }

  /** Moves meta's video state to what is on disk; nothing before the meta arrives. */
  async function syncDelivery(id: string) {
    if (!(await store.exists(id))) return;
    const delivery = await videoDelivery(id);
    await store.updateMeta(id, (m) => {
      if (m.kind !== "screenshot") m.delivery = delivery;
    });
  }

  async function finish(id: string, name: string) {
    const file = part(id, name);
    if (name === "meta.json") {
      await locked(`meta:${id}`, () => readFile(file).then((raw) => putMeta(id, raw)));
      await rm(file, { force: true });
    } else {
      await rename(file, store.file(id, name));
    }
    await rm(partInfo(id, name), { force: true });
    if (name === "video.mp4") await locked(`meta:${id}`, () => syncDelivery(id));
  }

  /** Takes one chunk. Answers with what has arrived of the file, and whether it is complete. */
  async function receive(id: string, name: string, url: URL, req: IncomingMessage): Promise<UploadStatus & { complete: boolean }> {
    check(id, name);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const total = Number(req.headers["x-tape-total"]);
    const sha256 = String(req.headers["x-tape-sha256"] ?? "").toLowerCase();
    const length = Number(req.headers["content-length"]);
    const limit = name === "video.mp4" || name === "image.png" || name === "poster.jpg" ? MAX_FILE_BYTES : MAX_TEXT_BYTES;
    if (!Number.isSafeInteger(total) || total < 0 || total > limit) throw httpError(400, "x-tape-total must be the file's size");
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw httpError(400, "x-tape-sha256 must be the file's SHA-256");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) throw httpError(400, "offset is outside the file");
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_CHUNK_BYTES || offset + length > total)
      throw httpError(400, `a chunk needs a content-length of at most ${MAX_CHUNK_BYTES} bytes, inside the file`);

    return locked(`file:${id}/${name}`, async () => {
      await mkdir(store.dir(id), { recursive: true });
      if (offset === 0) {
        await writeFile(partInfo(id, name), JSON.stringify({ total, sha256 } satisfies PartInfo));
        await writeFile(part(id, name), "");
      } else {
        const info = await readPartInfo(id, name);
        const received = (await sizeOf(part(id, name))) ?? 0;
        if (!info || info.total !== total || info.sha256 !== sha256 || received !== offset) {
          const has = info && info.total === total && info.sha256 === sha256 ? received : 0;
          throw httpError(409, `the server has ${has} bytes of this file; send from there`, { received: has });
        }
      }

      let got = 0;
      const count = new Transform({
        transform(chunk: Buffer, _enc, done) {
          got += chunk.length;
          done(got > length ? httpError(400, "the body is longer than content-length") : null, chunk);
        },
      });
      await pipeline(req, count, createWriteStream(part(id, name), { flags: "a" }));
      const received = (await sizeOf(part(id, name))) ?? 0;
      if (got !== length) throw httpError(400, `the chunk was cut short (${got} of ${length} bytes)`, { received });

      if (received < total) {
        if (name === "video.mp4") await locked(`meta:${id}`, () => syncDelivery(id));
        return { received, total, sha256, complete: false };
      }
      if ((await digest(part(id, name))) !== sha256) {
        await rm(part(id, name), { force: true });
        await rm(partInfo(id, name), { force: true });
        throw httpError(422, `${name} arrived, but its SHA-256 does not match; send it again`, { received: 0 });
      }
      await finish(id, name);
      return { received, total, sha256, complete: true };
    });
  }

  return { status, receive };
}

export type Uploads = ReturnType<typeof createUploads>;

/** For tests: where a part lands. */
export const partPath = (dir: string, name: string) => join(dir, `.${name}.part`);
