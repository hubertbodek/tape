import { chmod, copyFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { processRecording } from "../src/core/process.ts";
import { indexEvents, RecordingStore } from "../src/core/store.ts";
import {
  buildTitlePrompt,
  deterministicTitle,
  generateTitle,
  getTitleStatus,
  isLoopbackUrl,
  pickOllamaModel,
  pullOllamaModel,
  sanitizeTitle,
} from "../src/core/title.ts";
import { writeTranscript } from "../src/core/transcribe.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { CapturedEvent, RecordingMeta, TitlePullProgress, TitleStatus, TranscriptSegment } from "../src/core/types.ts";
import { sampleEvents, silentVideo, tempHome } from "./helpers.ts";

const START = 1_800_000_000_000;
const BASE_META: RecordingMeta = {
  id: "abc123def0",
  createdAt: "2026-12-05T10:00:00.000Z",
  startedAtMs: START,
  durationMs: 10_000,
  status: "ready",
};

function indexed(raw: CapturedEvent[]) {
  return indexEvents(raw, BASE_META);
}

describe("sanitizeTitle", () => {
  it("strips prefixes, quotes, markdown, think blocks and trailing punctuation", () => {
    expect(sanitizeTitle('Title: "Save button fails on invoice form."\nSecond line')).toBe("Save button fails on invoice form");
    expect(sanitizeTitle("**Tytuł:** „Błąd zapisu faktury”")).toBe("Błąd zapisu faktury");
    expect(sanitizeTitle("<think>let me think</think>\n# Database timeout on save!")).toBe("Database timeout on save");
    expect(sanitizeTitle("   \n  ")).toBeNull();
    expect(sanitizeTitle("x")).toBeNull();
  });

  it("clamps long titles at a word boundary", () => {
    const out = sanitizeTitle("One two three four five six seven eight nine ten", 22);
    expect(out).toBe("One two three four");
  });
});

describe("buildTitlePrompt", () => {
  it("includes voiceover, page and failure summaries without leaking bodies, secrets or query strings", () => {
    const events = indexed([
      { kind: "tab", t: START + 100, url: "http://localhost:3000/invoices/412?token=supersecret", title: "Invoice #412", initial: true },
      { kind: "input", t: START + 200, selector: "input[name=apiKey]", value: "sk-live-secret-999" },
      {
        kind: "network",
        t: START + 500,
        requestId: "r1",
        method: "PATCH",
        url: "http://localhost:3000/api/invoices/412?secret=1",
        resourceType: "fetch",
        status: 422,
        requestHeaders: { authorization: "Bearer hidden" },
        requestBody: '{"ssn":"123-45-6789"}',
        responseBody: '{"private":"nope"}',
      },
      { kind: "console", t: START + 600, level: "error", message: "Unhandled form error\nat stack.ts:12" },
      { kind: "click", t: START + 450, selector: "button#save", text: "Save changes" },
    ]);
    const transcript: TranscriptSegment[] = [{ startMs: 1000, endMs: 4000, text: "The save button fails with 422." }];

    const prompt = buildTitlePrompt({ transcript, language: "en", events });
    expect(prompt).toContain("Language: en");
    expect(prompt).toContain("Voiceover: The save button fails with 422.");
    expect(prompt).toContain("Page: Invoice #412 (localhost:3000/invoices/412)");
    expect(prompt).toContain("Failed requests: PATCH /api/invoices/412 → 422");
    expect(prompt).toContain("Console errors: Unhandled form error at stack.ts:12");
    expect(prompt).toContain("Clicks: Save changes");
    expect(prompt).not.toMatch(/supersecret|sk-live|123-45-6789|nope|hidden|secret=1/);
  });

  it("returns null when there is no speech and no events", () => {
    expect(buildTitlePrompt({ transcript: null, events: [] })).toBeNull();
  });
});

describe("deterministicTitle", () => {
  it("uses the first spoken sentence and strips English and Polish filler words", () => {
    expect(
      deterministicTitle({
        transcript: [
          { startMs: 0, endMs: 2500, text: "Okay, so, the save button failed." },
          { startMs: 2600, endMs: 5000, text: "The server returned a database timeout." },
        ],
        events: [],
      }),
    ).toBe("The save button failed");

    expect(
      deterministicTitle({
        transcript: [{ startMs: 0, endMs: 3000, text: "Zobacz, przycisk zapisu nie działa po zmianie daty." }],
        events: [],
      }),
    ).toBe("Przycisk zapisu nie działa po zmianie daty");
  });

  it("falls back to page title + failure or click when there is no voiceover", () => {
    const withFailure = indexed([
      { kind: "tab", t: START + 100, url: "http://localhost:3000/settings", title: "Settings", initial: true },
      {
        kind: "network",
        t: START + 500,
        requestId: "r1",
        method: "POST",
        url: "http://localhost:3000/api/save",
        resourceType: "fetch",
        status: 500,
      },
    ]);
    expect(deterministicTitle({ transcript: null, events: withFailure })).toBe("Settings — POST /api/save 500");

    const withClick = indexed([
      { kind: "navigation", t: START + 100, url: "http://localhost:3000/invoices/412?x=1" },
      { kind: "click", t: START + 400, selector: "button", text: "Save changes" },
    ]);
    expect(deterministicTitle({ transcript: null, events: withClick })).toBe("localhost:3000/invoices/412 — Save changes");

    expect(deterministicTitle({ transcript: null, events: [] })).toBeNull();
  });
});

describe("local-only guards & Ollama model selection", () => {
  it("only allows loopback HTTP URLs", () => {
    expect(isLoopbackUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isLoopbackUrl("http://localhost:11434")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:11434")).toBe(true);
    expect(isLoopbackUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLoopbackUrl("http://192.168.1.50:11434")).toBe(false);
    expect(isLoopbackUrl("https://localhost:11434")).toBe(false);
  });

  it("skips embedding models and picks the smallest chat model", () => {
    expect(
      pickOllamaModel([
        { name: "nomic-embed-text:latest", size: 274_000_000 },
        { name: "llama3.1:70b", size: 40_000_000_000 },
        { name: "qwen2.5:1.5b", size: 986_000_000 },
        { name: "bge-m3:latest", size: 1_200_000_000 },
      ]),
    ).toBe("qwen2.5:1.5b");
    expect(pickOllamaModel([{ name: "nomic-embed-text:latest", size: 274_000_000 }])).toBeNull();
  });
});

describe("generateTitle cascade", () => {
  const sampleInput = {
    transcript: [{ startMs: 0, endMs: 3000, text: "The save button fails with a 500 error." }],
    language: "en",
    events: indexed(sampleEvents(START)),
  };

  it("prefers Apple FoundationModels helper when available", async () => {
    const dir = await tempHome();
    const helper = join(dir, "mock-apple.sh");
    await writeFile(helper, "#!/bin/sh\ncat >/dev/null\necho '\"Save button 500 error\"'\n");
    await chmod(helper, 0o755);

    const res = await generateTitle(sampleInput, { appleHelper: helper, ollamaUrl: null });
    expect(res).toEqual({ title: "Save button 500 error", source: "apple" });
  });

  it("falls through from unavailable Apple helper to local Ollama, auto-detecting the smallest chat model", async () => {
    const dir = await tempHome();
    const unavailable = join(dir, "unavailable.sh");
    await writeFile(unavailable, "#!/bin/sh\nexit 2\n");
    await chmod(unavailable, 0o755);

    const seen: { model?: string; prompt?: string } = {};
    const server = createServer(async (req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(
          JSON.stringify({
            models: [
              { name: "nomic-embed-text:latest", size: 100 },
              { name: "llama3:8b", size: 5000 },
              { name: "qwen2.5:1.5b", size: 1000 },
            ],
          }),
        );
      }
      if (req.url === "/api/generate") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; prompt: string };
        seen.model = body.model;
        seen.prompt = body.prompt;
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ response: "<think>ok</think>\nTitle: Settings save returns 500." }));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await generateTitle(sampleInput, { appleHelper: unavailable, ollamaUrl: `http://127.0.0.1:${port}` });
      expect(res).toEqual({ title: "Settings save returns 500", source: "ollama" });
      expect(seen.model).toBe("qwen2.5:1.5b");
      expect(seen.prompt).toContain("Voiceover: The save button fails with a 500 error.");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("refuses non-loopback Ollama URLs and falls back deterministically", async () => {
    const res = await generateTitle(sampleInput, { appleHelper: null, ollamaUrl: "https://remote.example.com" });
    expect(res).toEqual({ title: "The save button fails with a 500 error", source: "deterministic" });
  });

  it("respects enabled: false", async () => {
    expect(await generateTitle(sampleInput, { enabled: false })).toBeNull();
  });
});

describe("processRecording auto-title", () => {
  it("generates a title when none was set and never overwrites a manual title", async () => {
    const store = new RecordingStore(await tempHome());

    // 1. Untitled recording gets a deterministic title from events (avoids repeating "Settings" already in /api/settings).
    const untitled = await store.create({ startedAtMs: START });
    await copyFile(silentVideo(), store.file(untitled.id, "video.mp4"));
    await store.appendEvents(untitled.id, [
      { kind: "tab", t: START + 100, url: "http://localhost:3000/settings", title: "Settings", initial: true },
      ...sampleEvents(START),
    ]);
    const done1 = await processRecording(store, untitled.id, {
      transcribe: false,
      title: { appleHelper: null, ollamaUrl: null },
    });
    expect(done1.status).toBe("ready");
    expect(done1.title).toBe("POST /api/settings 500");

    // 2. Recording with an existing title keeps it untouched.
    const titled = await store.create({ startedAtMs: START, title: "My manual title" });
    await copyFile(silentVideo(), store.file(titled.id, "video.mp4"));
    await store.appendEvents(titled.id, sampleEvents(START));
    const done2 = await processRecording(store, titled.id, {
      transcribe: false,
      title: { appleHelper: null, ollamaUrl: null },
    });
    expect(done2.status).toBe("ready");
    expect(done2.title).toBe("My manual title");
  });

  it("redoes a generated title once the transcript arrives, and keeps a title the user set over it", async () => {
    const store = new RecordingStore(await tempHome());
    const meta = await store.create({ startedAtMs: START });
    await copyFile(silentVideo(), store.file(meta.id, "video.mp4"));
    await store.appendEvents(meta.id, sampleEvents(START));
    const title = { appleHelper: null, ollamaUrl: null } as const;

    // Recorded before the whisper model was on disk: titled from the events alone.
    const first = await processRecording(store, meta.id, { transcribe: false, title });
    expect(first.title).toBe("localhost:3000/settings — POST /api/settings 500");
    expect(first.titleGenerated).toBe(true);

    // The waiting-transcript pass processes it again once whisper has run: the voiceover makes a better title.
    await writeTranscript(store.dir(meta.id), [{ startMs: 0, endMs: 2000, text: "The save button does nothing on the settings page." }]);
    const second = await processRecording(store, meta.id, { transcribe: false, title });
    expect(second.title).toBe("The save button does nothing on the settings page");
    expect(second.titleGenerated).toBe(true);

    // Renamed through the API: the user's title stays on every later pass.
    const daemon = await startDaemon({ store, log: () => {}, process: { transcribe: false, title } });
    try {
      const res = await fetch(`${daemon.url}/api/recordings/${meta.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Mine" }),
      });
      expect(((await res.json()) as RecordingMeta).titleGenerated).toBeUndefined();
    } finally {
      await daemon.close();
    }
    const third = await processRecording(store, meta.id, { transcribe: false, title });
    expect(third.title).toBe("Mine");
  });
});

describe("title status and local Ollama pull API", () => {
  it("reports setup instructions based on Ollama availability and rejects non-loopback pulls", async () => {
    const noOllama = await getTitleStatus({
      appleHelper: null,
      ollamaUrl: "http://127.0.0.1:1",
      ollamaInstalled: false,
      ollamaProbeTimeoutMs: 200,
    });
    expect(noOllama.active).toBe("deterministic");
    expect(noOllama.ollama.installed).toBe(false);
    expect(noOllama.ollama.running).toBe(false);
    expect(noOllama.setup.command).toContain("brew install ollama");
    expect(noOllama.setup.agentPrompt).toContain("qwen2.5:1.5b");

    await expect(pullOllamaModel("qwen2.5:1.5b", { ollamaUrl: "https://remote.example.com" })).rejects.toThrow(/loopback/i);
    await expect(pullOllamaModel("bad model; rm -rf /", { ollamaUrl: "http://127.0.0.1:11434" })).rejects.toThrow(/Invalid model/i);
  });

  it("exposes GET /api/titles and POST /api/titles/pull with streaming progress and SSE updates", async () => {
    const pulledModels: Array<{ name: string; size: number }> = [];
    const mockOllama = createServer(async (req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ models: pulledModels }));
      }
      if (req.url === "/api/pull" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { name: string };
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ status: "pulling manifest" })}\n`);
        res.write(`${JSON.stringify({ status: "downloading", completed: 500, total: 1000 })}\n`);
        await new Promise((r) => setTimeout(r, 40));
        pulledModels.push({ name: body.name, size: 986_000_000 });
        res.write(`${JSON.stringify({ status: "success" })}\n`);
        return res.end();
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockOllama.listen(0, "127.0.0.1", r));
    const ollamaPort = (mockOllama.address() as { port: number }).port;

    const daemon = await startDaemon({
      store: new RecordingStore(await tempHome()),
      log: () => {},
      process: { title: { appleHelper: null, ollamaUrl: `http://127.0.0.1:${ollamaPort}` } },
    });

    try {
      const before = (await (await fetch(`${daemon.url}/api/titles`)).json()) as TitleStatus;
      expect(before.active).toBe("deterministic");
      expect(before.ollama.running).toBe(true);
      expect(before.ollama.models).toEqual([]);
      expect(before.setup.command).toBe("ollama pull qwen2.5:1.5b");

      const bad = await fetch(`${daemon.url}/api/titles/pull`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "not valid!" }),
      });
      expect(bad.status).toBe(400);

      const started = await fetch(`${daemon.url}/api/titles/pull`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen2.5:1.5b" }),
      });
      expect(started.status).toBe(202);
      const startedBody = (await started.json()) as TitleStatus;
      expect((startedBody.ollama.pulling as TitlePullProgress | null)?.model).toBe("qwen2.5:1.5b");

      let after = startedBody;
      for (let i = 0; i < 40 && after.active !== "ollama"; i++) {
        await new Promise((r) => setTimeout(r, 25));
        after = (await (await fetch(`${daemon.url}/api/titles`)).json()) as TitleStatus;
      }
      expect(after.active).toBe("ollama");
      expect(after.model).toBe("qwen2.5:1.5b");
      expect(after.ollama.models).toEqual(["qwen2.5:1.5b"]);
      expect(after.ollama.pulling).toBeNull();
    } finally {
      await daemon.close();
      await new Promise<void>((r) => mockOllama.close(() => r()));
    }
  });
});
