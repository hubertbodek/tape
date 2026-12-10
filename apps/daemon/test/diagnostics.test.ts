import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { logFile, readTail, redact } from "../src/core/diagnostics.ts";
import { RecordingStore } from "../src/core/store.ts";
import { EXTENSION_IDS, startDaemon, type Daemon } from "../src/daemon/server.ts";
import { tempHome } from "./helpers.ts";

/** Shared with apps/macos/Tests/TapeTests/DiagnosticsTests.swift, so both redactors give the same text. */
const fixture = JSON.parse(await readFile(join(import.meta.dirname, "fixtures", "redaction.json"), "utf8")) as {
  home: string;
  cases: { name: string; input: string; expected: string }[];
};

/** Must never survive redaction, whatever the fixture's expected text says. */
const SECRETS = [
  "jane",
  "janet",
  "Bob",
  "hunter2",
  "s3cret",
  "alice",
  "abc.def-123",
  "dXNlcjpwYXNz",
  "tok_live_123",
  "AAA",
  "XYZ",
  "k-123",
  "shh",
  "sk-ant-api03",
  "ghp_0123",
  "xoxb-1234",
  "AKIAIOSFODNN7EXAMPLE",
  "AIzaSyA",
  "eyJhbGciOiJIUzI1NiJ9",
  "9f86d081884c7d659a2f",
  "Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0Lz",
  "jane.doe",
  "csrftoken=zzz",
  "fake123",
  "two",
  "three",
  "'a b'",
  "Private",
  "incident",
  "Tapeworm",
  "notes.txt",
  "hf_0123",
  "npm_abc",
  "Legal",
  "client-x",
  "sid=abc",
  "no closing",
  "also open",
  "x y",
  "Private%20Client",
  "incident",
  "Report.txt",
  "My Tools",
  "short-local-token",
  "abc.def",
  "on the next line",
  "Client.txt",
  "Tape.backup",
  "(copy)",
  "Tape 2",
  "app.bak",
  "Doe interview",
  "'s Files",
  "'s notes",
  "'s Tools",
  "Acme",
  "Brien",
  "' y",
  "Client Work",
  "Projects",
  "Inc",
  "here/",
  "North",
  "Review",
  "José",
];

describe("redact", () => {
  for (const c of fixture.cases) {
    it(c.name, () => {
      const out = redact(c.input, fixture.home);
      expect(out).toBe(c.expected);
      for (const s of SECRETS) expect(out).not.toContain(s);
    });
  }

  it("takes linear time on a long line (the log's byte window as one line)", () => {
    for (const unit of [
      "a",
      "a-",
      "a.",
      "ab12",
      "%41",
      "~/x ",
      '"',
      "token",
      "token-",
      "pwd",
      "auth-",
      "Bearer ",
      "'/Users/jane/x ",
      "'~/a's ",
      "~/a'b ",
      "\"~/a'b ",
      "éZx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0Lz ",
      "~/a b ",
      "~/a, ",
      "'~/a' b",
      '\\"~/a ',
      "~/a (b, ",
      "eyJabcdefghi-",
      '"~/a\\" ',
    ]) {
      const line = unit.repeat(Math.ceil((48 * 1024) / unit.length));
      const t = performance.now();
      redact(line, "/Users/jane");
      expect(performance.now() - t, unit).toBeLessThan(250);
    }
  });

  it("leaves a home that is a prefix of another user's alone, and ignores an empty or root home", () => {
    expect(redact("/Users/janet/x", "/Users/jane")).toBe("/Users/<user>/<path>");
    expect(redact("/opt/x", "/")).toBe("/opt/x");
    expect(redact("/opt/x", "")).toBe("/opt/x");
  });

  it("redacts a home outside /Users (a test's fake HOME) and one with regex characters", () => {
    expect(redact("log at /tmp/run (1)/fake-home/Library/Logs/Tape", "/tmp/run (1)/fake-home")).toBe("log at ~/Library/Logs/Tape");
    expect(redact("a /tmp/a.b/x b /tmp/aXb/x", "/tmp/a.b")).toBe("a ~/<path> b /tmp/aXb/x");
  });
});

describe("readTail", () => {
  it("returns the last lines whole, drops the line the byte window cut, and null without a readable file", async () => {
    const dir = await tempHome();
    const file = join(dir, "daemon.log");
    await writeFile(file, Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n") + "\n");
    expect((await readTail(file, 3))!.split("\n")).toEqual(["line 497", "line 498", "line 499"]);
    const windowed = (await readTail(file, 1000, 100))!.split("\n");
    expect(windowed.at(-1)).toBe("line 499");
    expect(windowed.every((l) => /^line \d+$/.test(l))).toBe(true);
    // A long line stays whole, so a token near its end is redacted in full, not cut below the pattern's length.
    const token = "ghp_0123456789abcdefghijABCDEFGHIJ";
    await writeFile(file, `${"x".repeat(395)} ${token}\n`);
    const long = (await readTail(file))!;
    expect(long).toBe(`${"x".repeat(395)} ${token}`);
    expect(redact(long, "/Users/jane")).toBe(`${"x".repeat(395)} <redacted>`);
    expect(await readTail(join(dir, "missing.log"))).toBeNull();
    expect(await readTail(dir)).toBeNull(); // a folder where the log should be
  });
});

describe("GET /api/diagnostics", () => {
  let daemon: Daemon;
  let home: string;
  const realHome = process.env.HOME;

  beforeAll(async () => {
    // The same path resolution as the app's log (~/Library/Logs/Tape/daemon.log), under a fake HOME.
    home = await tempHome();
    process.env.HOME = home;
    await mkdir(join(home, "Library", "Logs", "Tape"), { recursive: true });
    await writeFile(
      logFile(),
      [
        "[tape] old line",
        `[tape] listening on http://localhost:47823  (data: "${home}/Library/Application Support/Tape/recordings")`,
        "[tape] error GET /api/x: Authorization: Bearer sk-ant-api03-LEAKLEAKLEAKLEAKLEAK",
        "[tape] model download: fetch https://user:hunter2@example.com/m.bin?token=LEAK failed for /Users/someone/x",
        "",
      ].join("\n"),
    );
    daemon = await startDaemon({
      store: new RecordingStore(join(home, "tape")),
      port: 0,
      process: { transcribe: false },
      log: () => {},
      extensionHash: "abc123def456",
      models: { inUse: () => null },
    });
  });
  afterAll(async () => {
    await daemon?.close();
    process.env.HOME = realHome;
  });

  it("returns the setup report, health, connected browsers with versions and the redacted log tail as text", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext`, { origin: `chrome-extension://${EXTENSION_IDS[0]}` });
    await new Promise((r) => ws.on("open", r));
    ws.send(
      JSON.stringify({
        type: "hello",
        source: { id: "ext1", name: "Helium 141", kind: "chromium", version: "0.1.0", build: "abc123def456" },
      }),
    );
    // Until the hello is in, with no budget: the test's timeout ends a wait for one that never comes.
    while (!daemon.extensions().length) await new Promise((r) => setTimeout(r, 20));

    const res = await fetch(`${daemon.url}/api/diagnostics`);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    const text = await res.text();
    ws.close();

    expect(text).toContain(`Daemon: http://localhost:${daemon.port}, Node ${process.version}, checkout`);
    expect(text).toContain('Data: "~/<path>"');
    expect(text).toContain("Browsers connected: Helium 141 (Tape extension 0.1.0, build abc123def456)");
    expect(text).toMatch(/Models: whisper (missing|present)/);
    expect(text).toMatch(/Tools: ffmpeg /);
    expect(text).toContain('"extension": "abc123def456"');
    expect(text).toContain("Last lines of ~/Library/Logs/Tape/daemon.log");
    expect(text).toContain("[tape] old line");
    expect(text).toContain('(data: "~/Library/Application Support/Tape/recordings")');
    expect(text).toContain("for /Users/<user>/<path>");
    for (const leak of [home, "LEAK", "hunter2", "someone", "sk-ant"]) expect(text).not.toContain(leak);
  });

  it("says when there is no readable log, and still answers when the log is a folder", async () => {
    process.env.HOME = await tempHome();
    try {
      expect(await (await fetch(`${daemon.url}/api/diagnostics`)).text()).toContain("No readable log at ~/Library/Logs/Tape/daemon.log");
      await mkdir(logFile(), { recursive: true });
      const res = await fetch(`${daemon.url}/api/diagnostics`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("No readable log at ~/Library/Logs/Tape/daemon.log");
    } finally {
      process.env.HOME = home;
    }
  });
});
