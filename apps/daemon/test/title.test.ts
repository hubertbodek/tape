import { chmod, copyFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  ollamaChat,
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
    expect(prompt).toContain("Required output language: English (en)");
    expect(prompt).toContain("Voiceover: The save button fails with 422.");
    expect(prompt).toContain("Page: Invoice #412 (localhost:3000/invoices/412)");
    expect(prompt).toContain("Failed requests: PATCH /api/invoices/412 → 422");
    expect(prompt).toContain("Console errors: Unhandled form error at stack.ts:12");
    expect(prompt).toContain("Clicks: Save changes");
    expect(prompt).not.toMatch(/supersecret|sk-live|123-45-6789|nope|hidden|secret=1/);

    const plPrompt = buildTitlePrompt({
      transcript: [{ startMs: 0, endMs: 2000, text: "Brzydki scrollbar w dialogu." }],
      language: "pl",
      events: [],
    });
    expect(plPrompt).toContain("Required output language: Polish (pl)");
  });

  it("returns null when there is no speech and no events", () => {
    expect(buildTitlePrompt({ transcript: null, events: [] })).toBeNull();
    expect(buildTitlePrompt({ transcript: null, language: "pl", events: [] })).toBeNull();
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

  it("skips embedding models and ranks recommended & sweet-spot chat models ahead of tiny, thinking or huge models", () => {
    expect(
      pickOllamaModel([
        { name: "nomic-embed-text:latest", size: 274_000_000 },
        { name: "llama3.1:70b", size: 40_000_000_000 },
        { name: "qwen2.5:1.5b", size: 986_000_000 },
        { name: "bge-m3:latest", size: 1_200_000_000 },
      ]),
    ).toBe("qwen2.5:1.5b");

    expect(
      pickOllamaModel([
        { name: "qwen2.5:1.5b", size: 986_000_000 },
        { name: "qwen3:4b", size: 2_500_000_000 },
        { name: "gemma3:4b", size: 3_400_000_000 },
        { name: "gemma4:e2b", size: 7_500_000_000 },
      ]),
    ).toBe("gemma3:4b");

    expect(
      pickOllamaModel([
        { name: "qwen2.5:1.5b", size: 986_000_000 },
        { name: "qwen3:4b", size: 2_500_000_000 },
        { name: "llama3.2:3b", size: 2_000_000_000 },
        { name: "llama3.1:70b", size: 40_000_000_000 },
      ]),
    ).toBe("llama3.2:3b");

    expect(pickOllamaModel([{ name: "nomic-embed-text:latest", size: 274_000_000 }])).toBeNull();
    expect(
      pickOllamaModel([
        { name: "gpt-oss:120b-cloud", size: 384 },
        { name: "qwen3-coder:480b", remote_host: "https://ollama.com:443" },
      ]),
    ).toBeNull();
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

  it("falls through from unavailable Apple helper to local Ollama via /api/chat and respects preferred model + gemma4 think:false", async () => {
    const dir = await tempHome();
    const unavailable = join(dir, "unavailable.sh");
    await writeFile(unavailable, "#!/bin/sh\nexit 2\n");
    await chmod(unavailable, 0o755);

    const seen: Array<{ model: string; user: string; think?: boolean }> = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(
          JSON.stringify({
            models: [
              { name: "nomic-embed-text:latest", size: 100 },
              { name: "qwen2.5:1.5b", size: 986_000_000 },
              { name: "gemma3:4b", size: 3_400_000_000 },
              { name: "gemma4:e2b", size: 7_500_000_000 },
            ],
          }),
        );
      }
      if (req.url === "/api/chat") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
          think?: boolean;
        };
        const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";
        seen.push({ model: body.model, user: userMsg, think: body.think });
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ message: { content: "<think>ok</think>\nTitle: Settings save returns 500." } }));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      // The product gives a local Ollama 800 ms to answer /api/tags; a loaded runner can take longer to serve the mock.
      const auto = await generateTitle(sampleInput, {
        appleHelper: unavailable,
        ollamaUrl: `http://127.0.0.1:${port}`,
        ollamaProbeTimeoutMs: 30_000,
      });
      expect(auto).toEqual({ title: "Settings save returns 500", source: "ollama" });
      expect(seen[0]?.model).toBe("gemma3:4b");
      expect(seen[0]?.think).toBeUndefined();
      expect(seen[0]?.user).toContain("Voiceover: The save button fails with a 500 error.");

      const chosen = await generateTitle(sampleInput, {
        appleHelper: unavailable,
        ollamaUrl: `http://127.0.0.1:${port}`,
        ollamaProbeTimeoutMs: 30_000,
        preferredOllamaModel: "gemma4:e2b",
      });
      expect(chosen).toEqual({ title: "Settings save returns 500", source: "ollama" });
      expect(seen[1]?.model).toBe("gemma4:e2b");
      expect(seen[1]?.think).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("never sends text to an Ollama Cloud model, even one set by hand", async () => {
    let chats = 0;
    const server = createServer((req, res) => {
      if (req.url === "/api/chat") chats++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: { content: "ok" } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await ollamaChat("s", "u", { ollamaUrl: url, ollamaModel: "gpt-oss:120b-cloud" }, { numPredict: 8 })).toBeNull();
      expect(await ollamaChat("s", "u", { ollamaUrl: url, ollamaModel: "gemma3:4b" }, { numPredict: 8 })).toBe("ok");
      expect(chats).toBe(1);
    } finally {
      server.close();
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
    expect(noOllama.setup.agentPrompt).toContain("gemma3:4b");

    await expect(pullOllamaModel("gemma3:4b", { ollamaUrl: "https://remote.example.com" })).rejects.toThrow(/loopback/i);
    await expect(pullOllamaModel("bad model; rm -rf /", { ollamaUrl: "http://127.0.0.1:11434" })).rejects.toThrow(/Invalid model/i);
  });

  it("exposes GET /api/titles, PUT /api/titles/model, POST /api/titles/pull and POST /api/recordings/:id/title", async () => {
    const pulledModels: Array<{ name: string; size: number }> = [];
    const seenChatModels: string[] = [];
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
        pulledModels.push({ name: body.name, size: 3_400_000_000 });
        res.write(`${JSON.stringify({ status: "success" })}\n`);
        return res.end();
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
        seenChatModels.push(body.model);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ message: { content: `Title from ${body.model}` } }));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockOllama.listen(0, "127.0.0.1", r));
    const ollamaPort = (mockOllama.address() as { port: number }).port;

    const store = new RecordingStore(await tempHome());
    const daemon = await startDaemon({
      store,
      log: () => {},
      // A probe timeout well past the product's 800 ms: a loaded runner can be slow to serve the mock's /api/tags.
      process: { title: { appleHelper: null, ollamaUrl: `http://127.0.0.1:${ollamaPort}`, ollamaProbeTimeoutMs: 30_000 } },
    });

    try {
      const before = (await (await fetch(`${daemon.url}/api/titles`)).json()) as TitleStatus;
      expect(before.active).toBe("deterministic");
      expect(before.ollama.running).toBe(true);
      expect(before.ollama.models).toEqual([]);
      expect(before.setup.command).toBe("ollama pull gemma3:4b");

      const bad = await fetch(`${daemon.url}/api/titles/pull`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "not valid!" }),
      });
      expect(bad.status).toBe(400);

      const started = await fetch(`${daemon.url}/api/titles/pull`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemma3:4b" }),
      });
      expect(started.status).toBe(202);
      const startedBody = (await started.json()) as TitleStatus;
      expect((startedBody.ollama.pulling as TitlePullProgress | null)?.model).toBe("gemma3:4b");

      // The mock lists the model in /api/tags before it streams "success", so `active` can turn to "ollama"
      // while the pull is still finishing. Wait for both.
      // No retry cap: on a loaded runner the pull can take longer than any fixed budget, and the test's own
      // timeout ends a pull that never finishes.
      let after = startedBody;
      while (after.active !== "ollama" || after.ollama.pulling) {
        await new Promise((r) => setTimeout(r, 25));
        after = (await (await fetch(`${daemon.url}/api/titles`)).json()) as TitleStatus;
      }
      expect(after.active).toBe("ollama");
      expect(after.model).toBe("gemma3:4b");
      expect(after.ollama.models).toEqual(["gemma3:4b"]);
      expect(after.ollama.selectedModel).toBeNull();
      expect(after.ollama.pulling).toBeNull();

      // Add a second model and verify explicit selection persists and drives POST /api/recordings/:id/title.
      pulledModels.push({ name: "llama3.2:3b", size: 2_000_000_000 });
      const badSelect = await fetch(`${daemon.url}/api/titles/model`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "bad model!" }),
      });
      expect(badSelect.status).toBe(400);

      const selected = (await (
        await fetch(`${daemon.url}/api/titles/model`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "llama3.2:3b" }),
        })
      ).json()) as TitleStatus;
      expect(selected.model).toBe("llama3.2:3b");
      expect(selected.ollama.selectedModel).toBe("llama3.2:3b");

      const rec = await store.create({ startedAtMs: START, title: "Old bad title" });
      await writeTranscript(store.dir(rec.id), [{ startMs: 0, endMs: 2000, text: "Brzydki scrollbar w dialogu." }]);
      const regen = await fetch(`${daemon.url}/api/recordings/${rec.id}/title`, { method: "POST" });
      expect(regen.status).toBe(200);
      const regenBody = (await regen.json()) as RecordingMeta & { source: string };
      expect(regenBody.title).toBe("Title from llama3.2:3b");
      expect(regenBody.titleGenerated).toBe(true);
      expect(regenBody.source).toBe("ollama");
      expect(seenChatModels).toEqual(["llama3.2:3b"]);

      // Switching back to Auto restores gemma3:4b.
      const auto = (await (
        await fetch(`${daemon.url}/api/titles/model`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: null }),
        })
      ).json()) as TitleStatus;
      expect(auto.model).toBe("gemma3:4b");
      expect(auto.ollama.selectedModel).toBeNull();
    } finally {
      await daemon.close();
      await new Promise<void>((r) => mockOllama.close(() => r()));
    }
  });
});
