import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyDictationPatch,
  cleanWhisperText,
  createWhisperEngine,
  dictate,
  dictationDefaults,
  parseDictation,
  polishDictation,
  sanitizePolish,
  stripFillers,
  vocabularyPrompt,
  type WhisperEngine,
} from "../src/core/dictation.ts";
import { settingsFile } from "../src/core/retention.ts";
import { RecordingStore } from "../src/core/store.ts";
import type { DictationResult, DictationStatus } from "../src/core/types.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { tempHome } from "./helpers.ts";

/** A valid 16 kHz mono 16-bit WAV of `ms` silence, as the app posts it. */
function wav(ms = 500): Buffer {
  const samples = Math.round((16_000 * ms) / 1000);
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVE", 8, "latin1");
  b.write("fmt ", 12, "latin1");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24);
  b.writeUInt32LE(32_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "latin1");
  b.writeUInt32LE(samples * 2, 40);
  return b;
}

/**
 * Stand-ins for whisper.cpp in a temp folder: a whisper-server that listens on the unix socket it is given, answers
 * under its request path and logs every start and prompt, and a whisper-cli that writes the JSON whisper writes.
 */
async function fakeWhisper(text = " Um, open the pull request on GitHub. [BLANK_AUDIO]") {
  const dir = await tempHome();
  const log = join(dir, "server.log");
  const server = join(dir, "whisper-server");
  await writeFile(
    server,
    `#!/usr/bin/env node
const { createServer } = require("node:http");
const { appendFileSync } = require("node:fs");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const sock = arg("--host"), base = arg("--request-path");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ start: process.pid, args: process.argv.slice(2) }) + "\\n");
createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url === base + "/health") return res.end('{"status":"ok"}');
    if (req.method === "POST" && req.url === base + "/inference") {
      const body = Buffer.concat(chunks).toString("latin1");
      const prompt = /name="prompt"\\r\\n\\r\\n([^\\r]*)/.exec(body)?.[1] ?? null;
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt, wav: body.includes("RIFF") }) + "\\n");
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ text: ${JSON.stringify(text)} }));
    }
    res.statusCode = 404;
    res.end("not found");
  });
}).listen(sock);
`,
  );
  const cli = join(dir, "whisper-cli");
  await writeFile(
    cli,
    `#!/usr/bin/env node
const { writeFileSync, appendFileSync } = require("node:fs");
const prefix = process.argv[process.argv.indexOf("-of") + 1];
appendFileSync(${JSON.stringify(join(dir, "cli.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
writeFileSync(prefix + ".json", JSON.stringify({ transcription: [{ offsets: { from: 0, to: 900 }, text: ${JSON.stringify(text)} }] }));
`,
  );
  const broken = join(dir, "broken-server");
  await writeFile(broken, "#!/bin/sh\necho 'error: failed to load model' >&2\nexit 1\n");
  for (const f of [server, cli, broken]) await chmod(f, 0o755);
  const model = join(dir, "ggml-large-v3-turbo.bin");
  await writeFile(model, "");
  const lines = async () =>
    existsSync(log)
      ? (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map(
            (l) =>
              JSON.parse(l) as {
                start?: number;
                args?: string[];
                prompt?: string | null;
                wav?: boolean;
              },
          )
      : [];
  const cliCalls = async () => (existsSync(join(dir, "cli.log")) ? (await readFile(join(dir, "cli.log"), "utf8")).trim().split("\n") : []);
  return { dir, server, cli, broken, model, lines, cliCalls };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean | Promise<boolean>, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

describe("dictation: settings", () => {
  it("reads settings.json leniently: a missing or invalid field takes its default", () => {
    expect(parseDictation(undefined)).toEqual(dictationDefaults());
    expect(dictationDefaults()).toEqual({
      enabled: true,
      hotkey: "ctrl-opt-space",
      mode: "hold",
      autoPaste: true,
      polish: false,
      vocabulary: [],
    });
    expect(parseDictation({ hotkey: "opt+F13" }).hotkey).toBe("opt+F13");
    expect(parseDictation({ enabled: false, hotkey: "f19", mode: "toggle", vocabulary: [" Tape ", "tape", "", 3, "GitHub"] })).toEqual({
      ...dictationDefaults(),
      enabled: false,
      mode: "toggle",
      vocabulary: ["Tape", "GitHub"],
    });
  });

  it("applies a patch field by field and refuses values Settings does not offer", () => {
    const d = dictationDefaults();
    expect(applyDictationPatch(d, { polish: true, hotkey: "ctrl-opt-d" })).toEqual({ ...d, polish: true, hotkey: "ctrl-opt-d" });
    expect(applyDictationPatch(d, { vocabulary: ["  Claude   Code ", "worktree", "Worktree"] }).vocabulary).toEqual([
      "Claude Code",
      "worktree",
    ]);
    expect(() => applyDictationPatch(d, { hotkey: "cmd-q" })).toThrow(/does not know that key/);
    expect(() => applyDictationPatch(d, { hotkey: "cmd+KeyQ" })).toThrow(/⌘Q is an app shortcut/);
    expect(() => applyDictationPatch(d, { hotkey: 3 })).toThrow(/hotkey must be a string/);
    // A recorded shortcut is kept as written, and one that matches a preset is saved as the preset.
    expect(applyDictationPatch(d, { hotkey: "ctrl+opt+KeyK" }).hotkey).toBe("ctrl+opt+KeyK");
    expect(applyDictationPatch(d, { hotkey: "ctrl+shift+Space" }).hotkey).toBe("ctrl-shift-space");
    expect(() => applyDictationPatch(d, { mode: "always" })).toThrow(/mode must be/);
    expect(() => applyDictationPatch(d, { autoPaste: "yes" })).toThrow(/autoPaste must be true or false/);
    expect(() => applyDictationPatch(d, { vocabulary: "Tape" })).toThrow(/list of strings/);
    expect(() => applyDictationPatch(d, [])).toThrow(/JSON object/);
  });

  it("turns the vocabulary into Whisper's prompt, cut before it runs past Whisper's limit", () => {
    expect(vocabularyPrompt([])).toBeUndefined();
    expect(vocabularyPrompt(["Tape", "GitHub", "Claude Code"])).toBe("Tape, GitHub, Claude Code.");
    const long = vocabularyPrompt(Array.from({ length: 100 }, (_, i) => `term-number-${i}`))!;
    expect(long.length).toBeLessThanOrEqual(601);
    expect(long.endsWith("term-number-0.") || long.includes("term-number-1,")).toBe(true);
  });
});

describe("dictation: text", () => {
  it("drops Whisper's non-speech markers and subtitle credits", () => {
    expect(cleanWhisperText(" Open the PR. [BLANK_AUDIO] ")).toBe("Open the PR.");
    expect(cleanWhisperText("(music) Hello *laughs* there")).toBe("Hello there");
    expect(cleanWhisperText("Napisy stworzone przez społeczność Amara.org")).toBe("");
    expect(cleanWhisperText("[BLANK_AUDIO]")).toBe("");
    // Code and links are speech: a subscript and a site name stay.
    expect(cleanWhisperText("Return items[0] from the list.")).toBe("Return items[0] from the list.");
    expect(cleanWhisperText("Open amara.org and check the subtitles.")).toBe("Open amara.org and check the subtitles.");
    expect(cleanWhisperText("Open amara.org.")).toBe("Open amara.org.");
    expect(cleanWhisperText("Use [skip ci] in the commit title.")).toBe("Use [skip ci] in the commit title.");
    expect(cleanWhisperText("Please open amara.org.")).toBe("Please open amara.org.");
    expect(cleanWhisperText("Compute 2*3*4 now.")).toBe("Compute 2*3*4 now.");
    expect(cleanWhisperText("Run glob src/**/*.ts and a **bold** word.")).toBe("Run glob src/**/*.ts and a **bold** word.");
    expect(cleanWhisperText("Run chmod +x ./scripts/*.* now.")).toBe("Run chmod +x ./scripts/*.* now.");
    expect(cleanWhisperText("Return [sound, image] as a pair.")).toBe("Return [sound, image] as a pair.");
    expect(cleanWhisperText("[soft music] Hello there [Silence.]")).toBe("Hello there");
    expect(cleanWhisperText("Run glob *test*.ts now.")).toBe("Run glob *test*.ts now.");
    expect(cleanWhisperText("Hello *laughs*. There.")).toBe("Hello . There.");
    expect(cleanWhisperText("Hello [ Silence ] there [Music playing]")).toBe("Hello there");
  });

  it("strips English and Polish hesitations without touching real words", () => {
    expect(stripFillers("Um, open the, uh, pull request")).toBe("Open the, pull request");
    expect(stripFillers("yyy no więc eee otwórz PR-a")).toBe("No więc otwórz PR-a");
    expect(stripFillers("Hmm. The umbrella summary is humble")).toBe("The umbrella summary is humble");
    expect(stripFillers("Done. Um, next one")).toBe("Done. Next one");
    expect(stripFillers("Umbrella first. Hmmm okay")).toBe("Umbrella first. Okay");
    expect(stripFillers("uh")).toBe("");
  });

  it("takes the model's cleanup only when it cleaned up, not when it answered or rewrote", () => {
    const input = "um so I think we should uh merge the PR today";
    expect(sanitizePolish("I think we should merge the PR today.", input)).toBe("I think we should merge the PR today.");
    expect(sanitizePolish('<think>ok</think>\nCleaned text: "I think we should merge the PR today."', input)).toBe(
      "I think we should merge the PR today.",
    );
    expect(
      sanitizePolish("Sure! Here's a detailed plan for merging pull requests safely: first, run the tests; then...", input),
    ).toBeNull();
    expect(sanitizePolish("Merge.", input)).toBeNull();
    expect(sanitizePolish("   ", input)).toBeNull();
  });

  it("refuses a cleanup that drops the speaker's words, unless they corrected themselves", () => {
    const ask = "Um, please ask Kubrick's to review the pull request for tape on GitHub.";
    // Seen from a 4B model: the request read as meant for it.
    expect(sanitizePolish("Kubrix to review the pull request for tape on GitHub.", ask, ["Kubrix"])).toBeNull();
    // Seen when Whisper already spelled the terms right: they make up for no dropped word.
    expect(
      sanitizePolish(
        "Kubrix to review the pull request for tape on GitHub.",
        "Um, please ask Kubrix to review the pull request for tape on GitHub.",
        ["Kubrix", "GitHub"],
      ),
    ).toBeNull();
    expect(sanitizePolish("Please ask Kubrix to review the pull request for Tape on GitHub.", ask, ["Kubrix"])).toBe(
      "Please ask Kubrix to review the pull request for Tape on GitHub.",
    );
    expect(
      sanitizePolish("Otwórz ten pull request i sprawdź testy w CI.", "Yyy, otwórz proszę ten pull request i, eee, sprawdź testy w CI."),
    ).toBeNull();
    expect(
      sanitizePolish("Open this pull request and check the tests in CI.", "Yyy, otwórz proszę ten pull request i sprawdź testy w CI."),
    ).toBeNull();
    expect(
      sanitizePolish(
        "Otwórz proszę ten pull request i sprawdź testy w CI.",
        "Yyy, otwórz proszę ten pull request i, eee, sprawdź testy w CI.",
      ),
    ).toBe("Otwórz proszę ten pull request i sprawdź testy w CI.");
    expect(
      sanitizePolish(
        "The meeting is at 6 on Tuesday, and bring the laptop.",
        "So the meeting is at 5, no, at 6 on Tuesday, um, and bring the laptop.",
      ),
    ).toBe("The meeting is at 6 on Tuesday, and bring the laptop.");
    // A correction takes back only the words before it.
    expect(sanitizePolish("Do restart the daemon.", "No, do not restart the daemon.")).toBeNull();
    expect(sanitizePolish("Tell me what to do. Do restart the daemon.", "Tell me what to do, no, do not restart the daemon.")).toBeNull();
    expect(sanitizePolish("No, do restart the daemon.", "No, do not restart the daemon.")).toBeNull();
    expect(sanitizePolish("Do deploy it.", "Actually, do not deploy it.")).toBeNull();
    expect(
      sanitizePolish(
        "Deploy to production, but do run the migrations.",
        "Deploy to staging, no, to production, but do not run the migrations.",
      ),
    ).toBeNull();
    expect(sanitizePolish("Meet at 6.", "Meet at 5, no... at 6.")).toBe("Meet at 6.");
    expect(sanitizePolish("Meet at 6.", "Meet at five, no, at six.")).toBe("Meet at 6.");
    expect(sanitizePolish("Restart the daemon.", "If the answer is no, restart the daemon.")).toBeNull();
    // A digit stands in only for the number said.
    expect(
      sanitizePolish(
        "Step 1: Deploy to production, but do run the migrations.",
        "Deploy to staging, no, to production, but do not run the migrations.",
      ),
    ).toBeNull();
    expect(sanitizePolish("Set the timeout to 50 seconds.", "Set the timeout to fifteen seconds.")).toBeNull();
    expect(sanitizePolish("Set the timeout to 15 seconds.", "Set the timeout to fifteen seconds.")).toBe("Set the timeout to 15 seconds.");
    expect(sanitizePolish("I don’t think we should ship it today.", "I don't think we should, um, ship it today.")).toBe(
      "I don’t think we should ship it today.",
    );
    expect(
      sanitizePolish(
        "No, do restart the daemon on the staging server today and then tell the team in the channel what you changed there.",
        "No, do not restart the daemon on the staging server today and then tell the team in the channel what you changed there.",
      ),
    ).toBeNull();
    // A correction takes back only its own sentence.
    expect(
      sanitizePolish(
        "Check with the release manager before you continue and post the results in Slack.",
        "Do not push the change. Wait... Check with the release manager before you continue and post the results in Slack.",
      ),
    ).toBeNull();
    expect(sanitizePolish("Push it. Meet at 6.", "Push it. Meet at 5... no... at 6.")).toBe("Push it. Meet at 6.");
    // A "no" that ends the sentence or follows "if" takes nothing back.
    expect(sanitizePolish("Tell him the answer.", "Tell him the answer is no.")).toBeNull();
    expect(sanitizePolish("Sprawdź testy, a jeśli tak, napraw je.", "Sprawdź testy, a jeśli nie, napraw je.")).toBeNull();
    // "nie" and "no" are words, not a correction, unless a pause sets them apart.
    expect(sanitizePolish("Sprawdź proszę logi w CI, to ważne.", "Yyy, to nie działa, sprawdź proszę logi w CI.")).toBeNull();
    expect(
      sanitizePolish("There are tests for the parser in this repo yet.", "There are no tests for the parser in this repo yet."),
    ).toBeNull();
    expect(
      sanitizePolish(
        "Can you write a function that parses the config file?",
        "Uh can you like write a function that, you know, parses the config file?",
      ),
    ).toBe("Can you write a function that parses the config file?");
  });
});

describe("dictation: local cleanup (#79's engine)", () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function ollama(reply: string) {
    const seen: { system?: string; user?: string; model?: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "gemma3:4b", size: 3_300_000_000 }] }));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          model: string;
          messages: { content: string }[];
        };
        seen.push({ model: body.model, system: body.messages[0]?.content, user: body.messages[1]?.content });
        res.end(JSON.stringify({ message: { content: reply } }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}`, seen };
  }

  it("uses the local Ollama model with the vocabulary, and keeps its cleanup", async () => {
    const o = await ollama("Open the pull request on GitHub.");
    const out = await polishDictation("Um, open the pull request on github.", ["GitHub"], { appleHelper: null, ollamaUrl: o.url });
    expect(out).toEqual({ text: "Open the pull request on GitHub.", source: "ollama" });
    expect(o.seen[0]?.model).toBe("gemma3:4b");
    expect(o.seen[0]?.system).toMatch(/Never translate, summarize, answer/);
    expect(o.seen[0]?.user).toContain("Spell these terms exactly: GitHub");
    expect(o.seen[0]?.user).toContain("Um, open the pull request on github.");
  });

  it("falls back to the filler rules when the model answers instead of cleaning up, or when there is no model", async () => {
    const o = await ollama("Sure! Opening a pull request on GitHub takes a few steps. First, push your branch, then click Compare.");
    expect(await polishDictation("Um, open the PR.", [], { appleHelper: null, ollamaUrl: o.url })).toEqual({
      text: "Open the PR.",
      source: "rules",
    });
    expect(await polishDictation("Uh, ship it.", [], { appleHelper: null, ollamaUrl: null })).toEqual({
      text: "Ship it.",
      source: "rules",
    });
  });
});

describe("dictation: whisper engine", () => {
  const engines: WhisperEngine[] = [];
  afterEach(async () => {
    await Promise.all(engines.splice(0).map((e) => e.close()));
  });

  const cliBefore = process.env.TAPE_WHISPER;
  afterEach(() => {
    if (cliBefore === undefined) delete process.env.TAPE_WHISPER;
    else process.env.TAPE_WHISPER = cliBefore;
  });

  async function engine(fake: Awaited<ReturnType<typeof fakeWhisper>>, server: string | null, idleMs = 60_000) {
    // whisper-cli is looked up when a dictation falls back to it.
    process.env.TAPE_WHISPER = fake.cli;
    const e = createWhisperEngine({ model: () => fake.model, vad: () => null, server, idleMs });
    engines.push(e);
    return e;
  }

  async function wavFile(dir: string) {
    await mkdir(join(dir, "in"), { recursive: true });
    const f = join(dir, "in", "dictation.wav");
    await writeFile(f, wav());
    return f;
  }

  it("loads the model once: back-to-back dictations reuse the running whisper-server", async () => {
    const fake = await fakeWhisper();
    const e = await engine(fake, fake.server);
    expect(e.kind).toBe("server");
    expect(e.loaded()).toBe(false);
    const f = await wavFile(fake.dir);
    const first = await e.transcribe(f, { prompt: "Tape, GitHub." });
    const second = await e.transcribe(f);
    expect(first).toEqual({ text: " Um, open the pull request on GitHub. [BLANK_AUDIO]", engine: "server" });
    expect(second.engine).toBe("server");
    const log = await fake.lines();
    expect(log.filter((l) => l.start)).toHaveLength(1);
    expect(log.filter((l) => "prompt" in l).map((l) => l.prompt)).toEqual(["Tape, GitHub.", null]);
    expect(log.filter((l) => "wav" in l).every((l) => l.wav)).toBe(true);
    // A unix socket in a private folder, under a random path: nothing on the network can reach it.
    const args = log[0]!.args!;
    expect(args[args.indexOf("--host") + 1]).toMatch(/whisper\.sock$/);
    expect(args[args.indexOf("--request-path") + 1]).toMatch(/^\/[0-9a-f]{32}$/);
    expect(e.loaded()).toBe(true);
    expect(await fake.cliCalls()).toEqual([]);
  });

  it("unloads the model after the idle time and loads it again for the next dictation", async () => {
    const fake = await fakeWhisper();
    const e = await engine(fake, fake.server, 150);
    const f = await wavFile(fake.dir);
    await e.transcribe(f);
    const pid = (await fake.lines())[0]!.start!;
    expect(await until(() => !e.loaded())).toBe(true);
    expect(await until(() => !alive(pid))).toBe(true);
    await e.transcribe(f);
    expect((await fake.lines()).filter((l) => l.start)).toHaveLength(2);
  });

  it("warms the server ahead of a dictation, so the dictation finds the model loaded", async () => {
    const fake = await fakeWhisper();
    const e = await engine(fake, fake.server);
    await e.warm();
    expect(e.loaded()).toBe(true);
    await e.transcribe(await wavFile(fake.dir));
    expect((await fake.lines()).filter((l) => l.start)).toHaveLength(1);
  });

  it("falls back to whisper-cli when whisper-server fails or is not installed", async () => {
    const fake = await fakeWhisper(" Ship it.");
    const broken = await engine(fake, fake.broken);
    const f = await wavFile(fake.dir);
    expect(await broken.transcribe(f, { prompt: "Tape." })).toEqual({ text: "Ship it.", engine: "cli" });
    const call = JSON.parse((await fake.cliCalls())[0]!) as string[];
    expect(call[call.indexOf("--prompt") + 1]).toBe("Tape.");
    const none = await engine(fake, null);
    expect(none.kind).toBe("cli");
    expect((await none.transcribe(f)).engine).toBe("cli");
  });

  it("keeps the server for when the model arrives: a model still downloading is not a server failure", async () => {
    const fake = await fakeWhisper();
    process.env.TAPE_WHISPER = fake.cli;
    let model = join(fake.dir, "not-downloaded-yet.bin");
    const e = createWhisperEngine({ model: () => model, vad: () => null, server: fake.server });
    engines.push(e);
    await e.warm();
    await e.warm();
    expect(e.loaded()).toBe(false);
    model = fake.model;
    expect((await e.transcribe(await wavFile(fake.dir))).engine).toBe("server");
  });

  it("stops whisper-server when the daemon is killed, so no model stays loaded", async () => {
    const fake = await fakeWhisper();
    // A daemon stand-in in its own process: it warms the server, then gets SIGKILL (no cleanup code runs).
    const script = `
      import { createWhisperEngine } from ${JSON.stringify(join(import.meta.dirname, "../src/core/dictation.ts"))};
      const e = createWhisperEngine({ model: () => ${JSON.stringify(fake.model)}, vad: () => null, server: ${JSON.stringify(fake.server)} });
      await e.warm();
      console.log("warm " + e.loaded());
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    expect(await until(() => out.includes("warm true"), 10_000)).toBe(true);
    const pid = (await fake.lines())[0]!.start!;
    expect(alive(pid)).toBe(true);
    child.kill("SIGKILL");
    expect(await until(() => !alive(pid))).toBe(true);
  });
});

describe("dictation: /api/dictate and /api/dictation", () => {
  const daemons: Daemon[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.close()));
  });

  async function daemon(engine?: WhisperEngine) {
    const home = await tempHome();
    const fake = await fakeWhisper();
    const tmpDir = join(home, "dictation-tmp");
    await mkdir(tmpDir);
    const store = new RecordingStore(home);
    const d = await startDaemon({
      store,
      port: 0,
      log: () => {},
      process: { title: { appleHelper: null, ollamaUrl: null } },
      dictation: { tmpDir, engine, whisper: { model: () => fake.model, vad: () => null, server: fake.server } },
    });
    daemons.push(d);
    return { d, home, store, tmpDir, fake };
  }

  /** A request that declares 64 MB of audio: refused on the header, before the body is read. */
  const declaredTooLarge = (d: Daemon) =>
    new Promise<number>((resolve, reject) => {
      const req = request(`${d.url}/api/dictate`, { method: "POST", headers: { "content-length": 64 * 1024 * 1024 } }, (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on("error", reject);
      req.write(wav());
    });

  const post = (d: Daemon, body: Buffer | string, headers: Record<string, string> = {}) =>
    fetch(`${d.url}/api/dictate`, {
      method: "POST",
      headers: { "content-type": "audio/wav", ...headers },
      body: typeof body === "string" ? body : new Uint8Array(body),
    });

  it("transcribes the audio, deletes it, and adds nothing to the library", async () => {
    const { d, store, tmpDir, fake } = await daemon();
    const res = await post(d, wav());
    expect(res.status).toBe(200);
    const result = (await res.json()) as DictationResult;
    expect(result).toMatchObject({
      text: "Um, open the pull request on GitHub.",
      raw: "Um, open the pull request on GitHub.",
      polished: null,
      engine: "server",
      autoPaste: true,
    });
    expect(await readdir(tmpDir)).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect((await fake.lines()).filter((l) => "wav" in l)).toHaveLength(1);
  });

  it("passes the vocabulary to Whisper and cleans up the text when polish is on", async () => {
    const { d, home, fake } = await daemon();
    const put = await fetch(`${d.url}/api/dictation`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ polish: true, vocabulary: ["GitHub", "Tape"], autoPaste: false }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as DictationStatus).settings).toMatchObject({ polish: true, autoPaste: false });
    const result = (await (await post(d, wav())).json()) as DictationResult;
    // No local model in this test (no Apple helper, no Ollama): the filler rules clean it.
    expect(result).toMatchObject({ text: "Open the pull request on GitHub.", polished: "rules", autoPaste: false });
    expect((await fake.lines()).find((l) => "prompt" in l)?.prompt).toBe("GitHub, Tape.");
    const stored = JSON.parse(await readFile(settingsFile(home), "utf8")) as {
      dictation: unknown;
      retentionDays: unknown;
    };
    expect(stored.dictation).toEqual({ ...dictationDefaults(), polish: true, autoPaste: false, vocabulary: ["GitHub", "Tape"] });
  });

  it("deletes the audio when transcription fails too", async () => {
    const failing: WhisperEngine = {
      kind: "cli",
      idleMs: 0,
      loaded: () => false,
      warm: async () => {},
      transcribe: async () => {
        throw new Error("whisper-cli crashed");
      },
      close: async () => {},
    };
    const { d, tmpDir } = await daemon(failing);
    const res = await post(d, wav());
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe("whisper-cli crashed");
    expect(await readdir(tmpDir)).toEqual([]);
  });

  it("takes audio only from the app: no Origin, a WAV, a sane size, and no recording running", async () => {
    const { d, tmpDir } = await daemon();
    expect((await post(d, wav(), { origin: d.url })).status).toBe(403);
    expect((await post(d, wav(), { origin: "https://example.com" })).status).toBe(403);
    expect((await post(d, "not audio")).status).toBe(400);
    expect(await declaredTooLarge(d)).toBe(413);
    const rec = (await (
      await fetch(`${d.url}/api/recordings`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
    ).json()) as { id: string };
    expect((await post(d, wav())).status).toBe(409);
    await fetch(`${d.url}/api/recordings/${rec.id}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ discard: true }),
    });
    expect((await post(d, wav())).status).toBe(200);
    expect(await readdir(tmpDir)).toEqual([]);
  });

  it("keeps dictation settings when retention changes, refuses bad ones, and warms only for the app", async () => {
    const { d, home } = await daemon();
    const get = (await (await fetch(`${d.url}/api/dictation`)).json()) as DictationStatus;
    expect(get).toEqual({ settings: dictationDefaults(), engine: { kind: "server", loaded: false, idleMinutes: 5 } });
    const bad = await fetch(`${d.url}/api/dictation`, { method: "PUT", body: JSON.stringify({ hotkey: "cmd-w" }) });
    expect(bad.status).toBe(400);
    await fetch(`${d.url}/api/dictation`, { method: "PUT", body: JSON.stringify({ mode: "toggle", enabled: false }) });
    await fetch(`${d.url}/api/settings`, { method: "PUT", body: JSON.stringify({ retentionDays: 30 }) });
    const stored = JSON.parse(await readFile(settingsFile(home), "utf8")) as {
      retentionDays: number;
      dictation: { mode: string; enabled: boolean };
    };
    expect(stored.retentionDays).toBe(30);
    expect(stored.dictation).toMatchObject({ mode: "toggle", enabled: false });
    expect((await fetch(`${d.url}/api/dictation/warm`, { method: "POST", headers: { origin: d.url } })).status).toBe(403);
    expect((await fetch(`${d.url}/api/dictation/warm`, { method: "POST" })).status).toBe(202);
    expect(await until(async () => ((await (await fetch(`${d.url}/api/dictation`)).json()) as DictationStatus).engine.loaded)).toBe(true);
  });
});

describe("dictation: dictate()", () => {
  it("refuses something that is not a WAV before writing anything", async () => {
    const home = await tempHome();
    const engine = createWhisperEngine({ model: () => "/nope", vad: () => null, server: null });
    await expect(dictate(Buffer.from("hello"), { engine, settings: dictationDefaults(), tmpDir: home })).rejects.toThrow(/WAV/);
    expect(await readdir(home)).toEqual([]);
  });
});
