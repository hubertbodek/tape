import { existsSync, readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { embeddingModels, ollamaEmbedder } from "../src/core/embeddings.ts";
import { buildChunks, ftsQuery, indexFile, SearchIndex, searchRecordings, TITLE_AT, textHash } from "../src/core/search-index.ts";
import { indexEvents, RecordingStore } from "../src/core/store.ts";
import type { CapturedEvent, RecordingMeta, TranscriptSegment } from "../src/core/types.ts";
import { createIndexer, type Indexer } from "../src/daemon/indexer.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { createServer as createMcpServer } from "../src/mcp/server.ts";
import { tempHome } from "./helpers.ts";

const START = Date.UTC(2026, 11, 1, 10, 0, 0);

// A stand-in embedding model: each dimension is one concept, named in Polish and English, so a Polish voiceover and
// an English query land close together while sharing no word.
const CONCEPTS = [
  ["billing", "płatności", "payment", "invoice"],
  ["flicker", "skacze", "jumps", "glitch"],
  ["login", "logowanie", "sign"],
  ["save", "zapisz", "submit"],
];
function conceptVector(text: string): number[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const v = CONCEPTS.map((names) => words.filter((w) => names.some((n) => w.startsWith(n))).length);
  // Every other word lands in one of 64 buckets, weakly: different words, different directions.
  const rest = new Array<number>(64).fill(0);
  for (const w of words) {
    if (CONCEPTS.some((names) => names.some((n) => w.startsWith(n)))) continue;
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.codePointAt(0)!) % 64;
    rest[h]! += 0.2;
  }
  return [...v, ...rest, 0.01];
}

/** A loopback "Ollama" with the stand-in model. Counts the texts it embeds. */
async function fakeOllama(models = [{ name: "nomic-embed-text:latest" }, { name: "bge-m3:latest" }, { name: "gemma3:4b" }]) {
  const seen = { embedded: [] as string[], fail: false };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models }));
    if (req.url === "/api/embed") {
      if (seen.fail) {
        res.writeHead(500);
        return res.end("model crashed");
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        model: string;
        input: string[];
      };
      seen.embedded.push(...body.input);
      return res.end(
        JSON.stringify({
          model: body.model,
          embeddings: body.input.map(conceptVector),
        }),
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface Seed {
  title?: string;
  transcript?: TranscriptSegment[];
  events?: Array<{ ms: number; event: DistributiveOmit<CapturedEvent, "t"> }>;
}

async function seed(store: RecordingStore, s: Seed): Promise<RecordingMeta> {
  const meta = await store.create({ startedAtMs: START, title: s.title });
  await store.appendEvents(
    meta.id,
    (s.events ?? []).map(({ ms, event }) => ({ ...event, t: START + ms }) as CapturedEvent),
  );
  if (s.transcript) await writeFile(store.file(meta.id, "transcript.json"), JSON.stringify(s.transcript));
  return store.updateMeta(meta.id, (m) => {
    m.status = "ready";
    m.durationMs = 90_000;
    m.endedAtMs = START + 90_000;
    m.transcript = { status: s.transcript ? "done" : "none" };
  });
}

const BILLING: Seed = {
  title: "Nagranie 1",
  transcript: [
    { startMs: 2_000, endMs: 6_000, text: "Otwieram ustawienia konta." },
    {
      startMs: 24_000,
      endMs: 29_000,
      text: "Okno płatności skacze po kliknięciu zapisz.",
    },
  ],
  events: [
    {
      ms: 25_000,
      event: {
        kind: "click",
        selector: "button.primary",
        text: "Zapisz",
        tag: "button",
      },
    },
  ],
};
const ECONN: Seed = {
  title: "Proxy check",
  events: [
    {
      ms: 3_000,
      event: {
        kind: "navigation",
        url: "http://localhost:5173/dashboard?token=abc",
      },
    },
    {
      ms: 41_000,
      event: {
        kind: "console",
        level: "error",
        message: "connect ECONNREFUSED 127.0.0.1:5432",
      },
    },
  ],
};
const LOGIN: Seed = {
  title: "Logowanie przez Google",
  transcript: [{ startMs: 1_000, endMs: 4_000, text: "Logowanie przekierowuje w kółko." }],
};

describe("search: chunks", () => {
  it("windows voiceover, pages, clicks, errors, failures and OCR, and keeps bodies, headers and typed values out", () => {
    const meta: RecordingMeta = {
      id: "abcdef",
      createdAt: "",
      startedAtMs: 0,
      status: "ready",
      title: "Checkout",
    };
    const events = indexEvents(
      [
        {
          kind: "navigation",
          t: 500,
          url: "https://shop.test/cart?session=secret#x",
        },
        {
          kind: "input",
          t: 1_000,
          selector: "input[name=card]",
          value: "4111 1111 1111 1111",
        },
        {
          kind: "network",
          t: 1_500,
          requestId: "r1",
          method: "POST",
          url: "https://shop.test/api/pay?key=secret",
          resourceType: "fetch",
          status: 422,
          requestHeaders: { authorization: "Bearer topsecret" },
          requestBody: '{"card":"4111"}',
          responseBody: '{"error":"declined"}',
        },
        {
          kind: "network",
          t: 1_600,
          requestId: "r2",
          method: "GET",
          url: "https://shop.test/api/ok",
          resourceType: "fetch",
          status: 200,
        },
        { kind: "console", t: 1_700, level: "log", message: "debug noise" },
        { kind: "click", t: 21_000, selector: "button", text: "Pay now" },
      ],
      meta,
    );
    const chunks = buildChunks(meta, [{ startMs: 200, endMs: 900, text: "Płacę kartą" }], events, [
      { ms: 22_000, text: "Card declined" },
      { ms: 23_000, text: "Card declined" },
    ]);
    expect(chunks).toEqual([
      { atMs: TITLE_AT, text: "Checkout", times: [TITLE_AT] },
      {
        atMs: 200,
        text: "Płacę kartą\nPage: shop.test/cart\nFailed request: POST shop.test/api/pay → 422",
        times: [200, 500, 1_500],
      },
      { atMs: 21_000, text: 'Clicked "Pay now"\nOn screen: Card declined', times: [21_000, 22_000] },
    ]);
    const all = chunks.map((c) => c.text).join("\n");
    for (const secret of ["secret", "4111", "Bearer", 'declined"}', "debug noise", "api/ok"]) expect(all).not.toContain(secret);
  });

  it("quotes every word for FTS5, so search syntax in a query is only text", () => {
    expect(ftsQuery('ECONNREFUSED "a" OR NEAR(x*')).toBe('"econnrefused"* OR "a" OR "or" OR "near"* OR "x"');
    expect(ftsQuery("  ?! ")).toBeNull();
  });
});

describe("search: index and ranking", () => {
  const indexes: SearchIndex[] = [];
  afterEach(() => indexes.splice(0).forEach((i) => i.close()));

  async function openIndex() {
    const home = await tempHome();
    const index = (await SearchIndex.open(home, { create: true }))!;
    expect(index).not.toBeNull();
    indexes.push(index);
    return { home, index };
  }

  const put = (index: SearchIndex, id: string, chunks: Array<{ atMs: number; text: string }>, model: string | null) =>
    index.replace(
      id,
      "sig",
      chunks.map((c) => ({
        ...c,
        times: c.text.split("\n").map(() => c.atMs),
        hash: textHash(c.text),
        model,
        embedding: model ? Float32Array.from(normalize(conceptVector(c.text))) : null,
      })),
      model,
    );

  it("matches keywords with or without Polish diacritics, error codes and word prefixes", async () => {
    const { index } = await openIndex();
    put(index, "rec1", [{ atMs: 24_000, text: "Okno płatności skacze" }], null);
    put(
      index,
      "rec2",
      [
        {
          atMs: 41_000,
          text: "Console error: connect ECONNREFUSED 127.0.0.1:5432",
        },
      ],
      null,
    );
    expect(index.search("platnosci")).toEqual([
      {
        id: "rec1",
        atMs: 24_000,
        snippet: "Okno płatności skacze",
        match: "keyword",
      },
    ]);
    expect(index.search("econnrefused").map((h) => h.id)).toEqual(["rec2"]);
    expect(index.search("ECONN").map((h) => h.id)).toEqual(["rec2"]);
    expect(index.search("billing modal flickers")).toEqual([]);
  });

  it("ranks by meaning with embeddings, and a keyword and meaning match above either alone", async () => {
    const { index } = await openIndex();
    const model = "fake-embed";
    index.setModel(model);
    put(index, "polish", [{ atMs: 24_000, text: "Okno płatności skacze po kliknięciu zapisz" }], model);
    put(index, "english", [{ atMs: 5_000, text: "The billing page renders fine" }], model);
    put(index, "both", [{ atMs: 9_000, text: "billing dialog glitch on save" }], model);
    put(index, "unrelated", [{ atMs: 1_000, text: "Readme typo" }], model);
    const vector = Float32Array.from(normalize(conceptVector("billing dialog flickers on submit")));
    const hits = index.search("billing dialog flickers on submit", {
      vector,
      model,
    });
    expect(hits.map((h) => [h.id, h.match])).toEqual([
      ["both", "both"],
      ["english", "both"],
      ["polish", "semantic"],
    ]);
    expect(hits.find((h) => h.id === "polish")!.atMs).toBe(24_000);
  });

  it("points at the line that matched, not at the start of its window", async () => {
    const { index } = await openIndex();
    const text = "Opening the dashboard\nConsole error: connect ECONNREFUSED";
    index.replace("rec", "sig", [{ atMs: 1_000, text, times: [1_000, 19_000], hash: textHash(text), model: null, embedding: null }], null);
    expect(index.search("econnrefused")).toEqual([
      { id: "rec", atMs: 19_000, snippet: "Console error: connect ECONNREFUSED", match: "keyword" },
    ]);
  });

  it("leaves no words of a removed recording in the index file", async () => {
    const { home, index } = await openIndex();
    put(index, "gone", [{ atMs: 1_000, text: "zebrasecretpassword spoken here" }], null);
    put(index, "kept", [{ atMs: 2_000, text: "ordinary words" }], null);
    index.remove("gone");
    const bytes = ["", "-wal"]
      .map((s) => indexFile(home) + s)
      .filter((f) => existsSync(f))
      .map((f) => readFileSync(f).toString("latin1"))
      .join("");
    expect(index.search("zebrasecretpassword")).toEqual([]);
    expect(bytes).not.toContain("zebrasecretpassword");
  });

  it("empties the log once a reader that held it lets go", async () => {
    const { home, index } = await openIndex();
    put(index, "gone", [{ atMs: 1_000, text: "zebrasecretpassword spoken here" }], null);
    const { DatabaseSync } = await import("node:sqlite");
    const reader = new DatabaseSync(indexFile(home));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM chunks").get();
    expect(index.remove("gone")).toBe(false);
    reader.exec("COMMIT");
    reader.close();
    expect(index.checkpoint()).toBe(true);
    const bytes = ["", "-wal"]
      .map((s) => indexFile(home) + s)
      .filter((f) => existsSync(f))
      .map((f) => readFileSync(f).toString("latin1"))
      .join("");
    expect(bytes).not.toContain("zebrasecretpassword");
  });

  it("anchors a query of several words on the line holding most of them, and finds text inside words", async () => {
    const { index } = await openIndex();
    const text = 'Clicked "Save"\nConsole error: ECONNREFUSED after save\nPage: app.test/workspace';
    index.replace(
      "rec",
      "sig",
      [{ atMs: 1_000, text, times: [1_000, 17_000, 18_000], hash: textHash(text), model: null, embedding: null }],
      null,
    );
    expect(index.search("save ECONNREFUSED")[0]).toMatchObject({ atMs: 17_000, snippet: "Console error: ECONNREFUSED after save" });
    expect(index.search("space")[0]).toMatchObject({ atMs: 18_000, snippet: "Page: app.test/workspace", match: "keyword" });
    // Short text and text with no words, as the scan of an unindexed recording finds them.
    expect(index.search("pa")[0]).toMatchObject({ atMs: 18_000 });
    expect(index.search("/w")[0]).toMatchObject({ atMs: 18_000 });
    expect(index.search("\0=")).toEqual([]);
  });

  it("builds a torn index file again instead of turning search off", async () => {
    const home = await tempHome();
    await writeFile(indexFile(home), "not a database at all, just bytes left by a crash".repeat(100));
    const index = await SearchIndex.open(home, { create: true });
    expect(index).not.toBeNull();
    indexes.push(index!);
    expect(index!.state().size).toBe(0);
  });

  it("a reader gets no index where the daemon made none", async () => {
    const home = await tempHome();
    expect(await SearchIndex.open(home)).toBeNull();
    expect(existsSync(indexFile(home))).toBe(false);
  });
});

function normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

describe("search: embeddings from the local Ollama", () => {
  it("prefers multilingual embedding models and never a chat model", () => {
    expect(
      embeddingModels([
        { name: "gemma3:4b" },
        { name: "nomic-embed-text:latest" },
        { name: "jeffh/intfloat-multilingual-e5-small:f16" },
        { name: "bge-m3:latest" },
      ]),
    ).toEqual(["bge-m3:latest", "jeffh/intfloat-multilingual-e5-small:f16", "nomic-embed-text:latest"]);
    // Newer Ollama says what a model does: that wins over its name.
    expect(
      embeddingModels([
        { name: "gemma4:e2b", capabilities: ["completion", "vision"] },
        { name: "my-retriever", capabilities: ["embedding"] },
        { name: "nomic-embed-text", capabilities: ["embedding"] },
        { name: "qwen3-embedding:8b-cloud", capabilities: ["embedding"] },
      ]),
    ).toEqual(["nomic-embed-text", "my-retriever"]);
  });

  it("embeds through loopback only, with the model's query and document prefixes", async () => {
    const ollama = await fakeOllama([{ name: "multilingual-e5-small" }]);
    try {
      const e = (await ollamaEmbedder({ ollamaUrl: ollama.url }))!;
      expect(e.model).toBe("multilingual-e5-small");
      const [v] = await e.embed(["billing"], "query");
      expect(Math.hypot(...v!)).toBeCloseTo(1, 5);
      await e.embed(["okno"], "document");
      expect(ollama.seen.embedded).toEqual(["query: billing", "passage: okno"]);
    } finally {
      await ollama.close();
    }
    expect(await ollamaEmbedder({ ollamaUrl: "http://192.168.1.5:11434" })).toBeNull();
    expect(await ollamaEmbedder({ ollamaUrl: null })).toBeNull();
    expect(
      await ollamaEmbedder({
        ollamaUrl: "http://127.0.0.1:1",
        probeTimeoutMs: 200,
      }),
    ).toBeNull();
  });
});

describe("search: the indexer", () => {
  let ollama: Awaited<ReturnType<typeof fakeOllama>>;
  const open: Indexer[] = [];
  beforeAll(async () => {
    ollama = await fakeOllama();
  });
  afterAll(() => ollama.close());
  afterEach(async () => {
    await Promise.all(open.splice(0).map((i) => i.close()));
    ollama.seen.fail = false;
  });

  async function library(withOllama = true) {
    const home = await tempHome();
    const store = new RecordingStore(home);
    const billing = await seed(store, BILLING);
    const econn = await seed(store, ECONN);
    const login = await seed(store, LOGIN);
    const indexer = await createIndexer({
      home,
      store,
      log: () => {},
      embed: { ollamaUrl: withOllama ? ollama.url : null },
    });
    open.push(indexer);
    return { home, store, indexer, billing, econn, login };
  }

  it("indexes the library and finds a Polish moment from an English description", async () => {
    const { indexer, billing } = await library();
    indexer.reconcile();
    await indexer.idle();
    const found = await indexer.search("billing dialog flickers on submit");
    expect(found.mode).toBe("hybrid");
    expect(found.model).toBe("bge-m3:latest");
    expect(found.results[0]).toMatchObject({
      id: billing.id,
      atMs: 24_000,
      ref: "tape://1/@0:24",
      viewerPath: `/r/${billing.id}?at=24000`,
      match: "semantic",
    });
    expect(found.results[0]!.snippet).toContain("Okno płatności skacze");

    const exact = await indexer.search("ECONNREFUSED");
    expect(exact.results[0]).toMatchObject({ ref: "tape://2/@0:41" });
    expect(exact.results[0]!.match).not.toBe("semantic");
    expect(exact.results[0]!.snippet).toContain("ECONNREFUSED");
  });

  it("indexes keywords only without an embedding model", async () => {
    const { indexer, login } = await library(false);
    indexer.reconcile();
    await indexer.idle();
    const found = await indexer.search("logowanie");
    expect(found.mode).toBe("keyword");
    expect(found.results.map((r) => r.id)).toEqual([login.id]);
    expect(found.results[0]!.ref).toBe("tape://3/logowanie-przez-google");
    expect((await indexer.search("billing dialog flickers")).results).toEqual([]);
  });

  it("embeds only what changed when a recording is renamed", async () => {
    const { store, indexer, econn } = await library();
    indexer.reconcile();
    await indexer.idle();
    ollama.seen.embedded.length = 0;
    await store.updateMeta(econn.id, (m) => {
      m.title = "Database refuses connections";
    });
    indexer.schedule(econn.id);
    await indexer.idle();
    expect(ollama.seen.embedded).toEqual(["Database refuses connections"]);
    expect((await indexer.search("refuses")).results[0]).toMatchObject({
      id: econn.id,
      ref: "tape://2/database-refuses-connections",
    });
  });

  it("prunes a deleted recording, and one removed behind its back on the next pass", async () => {
    const { store, indexer, econn, login } = await library();
    indexer.reconcile();
    await indexer.idle();
    // Delete moves the folder to the Trash, then drops the recording from the index.
    await rm(store.dir(econn.id), { recursive: true });
    indexer.remove(econn.id);
    await indexer.idle();
    expect((await indexer.search("ECONNREFUSED")).results).toEqual([]);
    await rm(store.dir(login.id), { recursive: true });
    indexer.reconcile();
    await indexer.idle();
    expect((await indexer.search("ECONNREFUSED")).results).toEqual([]);
    expect((await indexer.search("logowanie")).results).toEqual([]);
  });

  it("keeps keywords when embedding fails, and embeds once the model works again", async () => {
    const { indexer, billing } = await library();
    ollama.seen.fail = true;
    indexer.reconcile();
    await indexer.idle();
    expect((await indexer.search("zapisz")).results[0]).toMatchObject({
      id: billing.id,
    });
    ollama.seen.fail = false;
    indexer.reconcile();
    await indexer.idle();
    expect((await indexer.search("billing dialog flickers")).results[0]).toMatchObject({ id: billing.id, match: "semantic" });
  });

  it("never finds typed values or request bodies in recordings it scans", async () => {
    const store = new RecordingStore(await tempHome());
    await seed(store, {
      title: "Sign in",
      events: [
        { ms: 1_000, event: { kind: "input", selector: "#pw", value: "hunter22" } },
        {
          ms: 2_000,
          event: {
            kind: "network",
            requestId: "r1",
            method: "POST",
            url: "http://x.test/login",
            resourceType: "fetch",
            status: 401,
            requestBody: '{"pw":"hunter22"}',
          },
        },
      ],
    });
    expect((await searchRecordings(store, "hunter22", { index: null, embedder: null })).results).toEqual([]);
    expect((await searchRecordings(store, "login", { index: null, embedder: null })).results).toMatchObject([
      { atMs: 2_000, snippet: "Failed request: POST x.test/login → 401" },
    ]);
  });

  it("builds a damaged index again and indexes the library into it", async () => {
    const { home, store, indexer, econn } = await library(false);
    indexer.reconcile();
    await indexer.idle();
    await indexer.close();
    // Keep the header page, so the file opens, and wreck the tables behind it.
    const bytes = await readFile(indexFile(home));
    bytes.fill(0xa5, 4096);
    await writeFile(indexFile(home), bytes);

    const logs: string[] = [];
    const again = await createIndexer({ home, store, log: (m) => logs.push(m), embed: { ollamaUrl: null } });
    open.push(again);
    again.reconcile();
    await again.idle();
    expect(logs.some((m) => m.includes("building it again"))).toBe(true);
    const found = await again.search("econnrefused");
    expect(found).toMatchObject({ mode: "keyword", results: [{ id: econn.id, atMs: 41_000 }] });
  });

  it("scans files when the index fails mid-search, and says so", async () => {
    const store = new RecordingStore(await tempHome());
    const econn = await seed(store, ECONN);
    const errors: unknown[] = [];
    const broken = {
      state: () => {
        throw new Error("database disk image is malformed");
      },
    } as unknown as SearchIndex;
    const found = await searchRecordings(store, "econnrefused", { index: broken, embedder: null, onIndexError: (e) => errors.push(e) });
    expect(found).toMatchObject({ mode: "substring", results: [{ id: econn.id, atMs: 41_000 }] });
    expect(errors).toHaveLength(1);
  });

  it("scans recordings the index does not hold yet, substring by substring", async () => {
    const home = await tempHome();
    const store = new RecordingStore(home);
    const econn = await seed(store, ECONN);
    const found = await searchRecordings(store, "econnrefused", {
      index: null,
      embedder: null,
    });
    expect(found.mode).toBe("substring");
    expect(found.results).toMatchObject([{ id: econn.id, atMs: 41_000, ref: "tape://1/@0:41", match: "substring" }]);
  });
});

describe("search over MCP and HTTP", () => {
  let ollama: Awaited<ReturnType<typeof fakeOllama>>;
  let daemon: Daemon;
  let store: RecordingStore;
  let ids: { billing: string; econn: string };
  const prevUrl = process.env.TAPE_OLLAMA_URL;

  beforeAll(async () => {
    ollama = await fakeOllama();
    process.env.TAPE_OLLAMA_URL = ollama.url;
    store = new RecordingStore(await tempHome());
    ids = {
      billing: (await seed(store, BILLING)).id,
      econn: (await seed(store, ECONN)).id,
    };
    daemon = await startDaemon({
      store,
      port: 0,
      log: () => {},
      trashDir: join(dirname(store.root), "trash"),
      process: {
        transcribe: false,
        title: { appleHelper: null, ollamaUrl: null },
      },
      search: { embed: { ollamaUrl: ollama.url } },
    });
    await daemon.indexed();
  });

  afterAll(async () => {
    await daemon?.close();
    await ollama?.close();
    if (prevUrl === undefined) delete process.env.TAPE_OLLAMA_URL;
    else process.env.TAPE_OLLAMA_URL = prevUrl;
  });

  it("GET /api/search answers with anchored results, and a deleted recording leaves them", async () => {
    expect(existsSync(indexFile(dirname(store.root)))).toBe(true);
    const search = async (q: string) => (await fetch(`${daemon.url}/api/search?q=${encodeURIComponent(q)}`)).json();
    expect(await search("payment glitch")).toMatchObject({
      mode: "hybrid",
      results: [
        {
          id: ids.billing,
          ref: "tape://1/@0:24",
          viewerPath: `/r/${ids.billing}?at=24000`,
        },
      ],
    });
    expect((await fetch(`${daemon.url}/api/search?q=`)).status).toBe(400);

    expect(
      (
        await fetch(`${daemon.url}/api/recordings/${ids.econn}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    await daemon.indexed();
    expect((await search("ECONNREFUSED")).results).toEqual([]);
  });

  it("search_recordings returns tape://N/@M:SS refs and why each matched", async () => {
    const server = createMcpServer(store);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const res = (await client.callTool({
        name: "search_recordings",
        arguments: { query: "billing dialog flickers" },
      })) as {
        content: Array<{ text: string }>;
      };
      const text = res.content[0]!.text;
      expect(text).toContain("Search: keywords + meaning (bge-m3:latest)");
      expect(text).toContain(`tape://1/@0:24`);
      expect(text).toContain("meaning match at 0:24: ");
      expect(text).toContain("Okno płatności skacze");
      const none = (await client.callTool({
        name: "search_recordings",
        arguments: { query: "zzzqqq" },
      })) as { content: Array<{ text: string }> };
      expect(none.content[0]!.text).toContain('No recordings match "zzzqqq"');
    } finally {
      await client.close();
    }
  });
});
