// Quick dispatch (#90): the target config Settings saves, and running a target without a shell, so nothing a
// recording carries (title, slug, note) can add a command or an argument.
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DISPATCH_PRESETS,
  buildArgs,
  cleanNote,
  readDispatch,
  splitCommand,
  validateTargets,
  type DispatchValues,
} from "../src/core/dispatch.ts";
import { UNPACKED_EXTENSION_ID } from "../src/core/extension.ts";
import { settingsFile } from "../src/core/retention.ts";
import { RecordingStore } from "../src/core/store.ts";
import { runDispatch } from "../src/daemon/dispatch.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { tempHome } from "./helpers.ts";

/** What a recording with a hostile title and a hostile note fills in. */
const HOSTILE = `"; touch PWNED; echo "$(touch PWNED2) \`touch PWNED3\` --dangerously-skip-permissions`;
const values = (over: Partial<DispatchValues> = {}): DispatchValues => ({
  ref: "tape://12/login-button-broken",
  note: "",
  url: "http://localhost:47823/r/abc123def4",
  id: "abc123def4",
  number: "12",
  ...over,
});

describe("dispatch: splitting a command template", () => {
  it("splits like shell words, without running a shell", () => {
    expect(splitCommand(`claude -p "Inspect and fix {{ref}}. {{note}}"`)).toEqual(["claude", "-p", "Inspect and fix {{ref}}. {{note}}"]);
    expect(splitCommand(`a 'b c' "d \\"e\\" \\\\" f\\ g  ''`)).toEqual(["a", "b c", 'd "e" \\', "f g", ""]);
    expect(splitCommand(`echo '$HOME | ; & > <'`)).toEqual(["echo", "$HOME | ; & > <"]);
  });

  it("refuses shell syntax it would not honour, and unclosed quotes", () => {
    for (const bad of ["claude -p x | tee log", "cd app && claude", "a; b", "a > out", "echo $(id)", "echo `id`", "echo $HOME"])
      expect(() => splitCommand(bad), bad).toThrow(/without a shell/);
    expect(() => splitCommand(`claude "unclosed`)).toThrow(/unclosed "/);
    expect(() => splitCommand(`claude trailing\\`)).toThrow(/backslash/);
  });
});

describe("dispatch: filling placeholders", () => {
  it("puts each value inside its own argument, verbatim, however hostile", () => {
    const args = buildArgs(`claude -p "Fix {{ref}}. {{note}}" --title {{ref}}`, values({ note: HOSTILE }));
    expect(args).toEqual(["claude", "-p", `Fix tape://12/login-button-broken. ${HOSTILE}`, "--title", "tape://12/login-button-broken"]);
  });

  it("leaves out an argument that is only an empty note, and trims what a blank note leaves", () => {
    expect(buildArgs(`script {{ref}} {{note}}`, values())).toEqual(["script", "tape://12/login-button-broken"]);
    expect(buildArgs(`claude -p "Fix {{ref}}. {{note}}"`, values())).toEqual(["claude", "-p", "Fix tape://12/login-button-broken."]);
    expect(buildArgs(`script '' {{note}}`, values())).toEqual(["script", ""]);
  });

  it("URI-encodes with |uri, for deep links, and never expands a placeholder a value brings", () => {
    expect(buildArgs(`open "t3code://new?prompt={{note|uri}}&ref={{ref|uri}}"`, values({ note: "a&b={{ref}}" }))).toEqual([
      "open",
      "t3code://new?prompt=a%26b%3D%7B%7Bref%7D%7D&ref=tape%3A%2F%2F12%2Flogin-button-broken",
    ]);
    expect(buildArgs(`script {{note}}`, values({ note: "{{url}}" }))).toEqual(["script", "{{url}}"]);
  });
});

describe("dispatch: presets", () => {
  it("are all targets Settings would save", () => {
    expect(() => validateTargets(DISPATCH_PRESETS.map(({ name, command }) => ({ name, command })))).not.toThrow();
  });

  it("T3 Code opens one t3code://new link with the ref and note encoded in its prompt", () => {
    const t3 = DISPATCH_PRESETS.find((p) => p.name === "T3 Code")!;
    const [program, link, ...rest] = buildArgs(t3.command, values({ note: "Only on Safari & after a coupon" }));
    expect([program, rest]).toEqual(["open", []]);
    const url = new URL(link!);
    expect([url.protocol, url.host]).toEqual(["t3code:", "new"]);
    expect([...url.searchParams.keys()]).toEqual(["prompt"]);
    expect(url.searchParams.get("prompt")).toBe(
      "Inspect and fix the bug in tape://12/login-button-broken. Only on Safari & after a coupon",
    );
  });
});

describe("dispatch: the targets Settings saves", () => {
  it("keeps a name, a command and a working directory, and gives each a stable id", () => {
    const targets = validateTargets([
      { name: "Claude Code", command: ` claude -p "Fix {{ref}}" `, cwd: "~/Developer/app" },
      { name: "Claude Code", command: "codex exec {{ref}}" },
      { id: "mine", name: "Script", command: "~/bin/dispatch {{ref}} {{note|uri}}", cwd: "" },
    ]);
    expect(targets).toEqual([
      { id: "claude-code", name: "Claude Code", command: `claude -p "Fix {{ref}}"`, cwd: "~/Developer/app" },
      { id: "claude-code-2", name: "Claude Code", command: "codex exec {{ref}}" },
      { id: "mine", name: "Script", command: "~/bin/dispatch {{ref}} {{note|uri}}" },
    ]);
  });

  it("refuses what could run something other than what the person typed", () => {
    const one = (t: Record<string, unknown>) => () => validateTargets([{ name: "T", command: "claude {{ref}}", ...t }]);
    expect(one({ command: "{{ref}} --help" })).toThrow(/program to run cannot be a placeholder/);
    expect(one({ command: "/usr/bin/{{note}}" })).toThrow(/program to run cannot be a placeholder/);
    expect(one({ command: "claude {{title}}" })).toThrow(/uses \{\{title\}\}/);
    expect(one({ command: "claude {{ref" })).toThrow(/not a placeholder/);
    expect(one({ command: "claude {{ref}} && rm -rf ~" })).toThrow(/without a shell/);
    expect(one({ cwd: "relative/dir" })).toThrow(/full path/);
    expect(one({ cwd: "/tmp/{{id}}" })).toThrow(/placeholders/);
    expect(one({ name: " " })).toThrow(/needs a name/);
    expect(one({ command: "" })).toThrow(/needs a command/);
    expect(() => validateTargets(Array.from({ length: 10 }, (_, i) => ({ name: `T${i}`, command: "x" })))).toThrow(/At most 9/);
    expect(() => validateTargets("nope")).toThrow(/must be a list/);
  });

  it("drops a hand-edited target that no longer checks out instead of the whole file", () => {
    expect(
      readDispatch({
        targets: [
          { name: "ok", command: "a {{ref}}" },
          { name: "bad", command: "{{ref}}" },
        ],
      }),
    ).toEqual({
      targets: [{ id: "ok", name: "ok", command: "a {{ref}}" }],
    });
    expect(readDispatch("junk")).toBeUndefined();
  });

  it("cleans the note: control characters out, length capped", () => {
    expect(cleanNote("  fix\u0007 the\u001b[31m button\n")).toBe("fix the[31m button");
    expect(cleanNote(undefined)).toBe("");
    expect(() => cleanNote(42)).toThrow(/text/);
    expect(() => cleanNote("x".repeat(2001))).toThrow(/longer/);
  });
});

/** A script that writes the argv and environment it got, as JSON, to $OUT; so a test sees exactly what ran. */
async function argvRecorder(dir: string, exitCode = 0) {
  const script = join(dir, `record-argv-${exitCode}.mjs`);
  await writeFile(
    script,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), ref: process.env.TAPE_REF, note: process.env.TAPE_NOTE }));
console.log("recorder says hi");
process.exit(${exitCode});
`,
  );
  await chmod(script, 0o755);
  return script;
}

const waitFor = async (file: string) => {
  for (let end = Date.now() + 5000; !existsSync(file) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  return JSON.parse(await readFile(file, "utf8")) as { argv: string[]; cwd: string; ref: string; note: string };
};

describe("dispatch: running a target", () => {
  it("passes a hostile note as one argument and runs no shell", async () => {
    const home = await tempHome();
    const work = join(home, "work");
    await mkdir(work);
    const script = await argvRecorder(home);
    const out = join(home, "out.json");
    const result = await runDispatch(
      { id: "t", name: "Recorder", command: `${script} --ref {{ref}} "note: {{note}}"`, cwd: work },
      values({ note: HOSTILE }),
      { logDir: join(home, "dispatch"), home, env: { OUT: out }, graceMs: 2000 },
    );
    expect(result).toMatchObject({ ok: true, target: "Recorder", exitCode: 0 });
    const ran = await waitFor(out);
    expect(ran.argv).toEqual(["--ref", "tape://12/login-button-broken", `note: ${HOSTILE}`]);
    expect(ran.ref).toBe("tape://12/login-button-broken");
    expect(ran.note).toBe(HOSTILE);
    expect(ran.cwd).toBe(await import("node:fs/promises").then((fs) => fs.realpath(work)));
    for (const dir of [home, work]) expect((await readdir(dir)).filter((f) => f.startsWith("PWNED"))).toEqual([]);
    expect(await readFile(result.log, "utf8")).toContain("recorder says hi");
  });

  it("expands ~ in the program and the working directory", async () => {
    const home = await tempHome();
    await mkdir(join(home, "bin"));
    const script = await argvRecorder(join(home, "bin"));
    const out = join(home, "out.json");
    await runDispatch({ id: "t", name: "Recorder", command: `~/bin/${script.split("/").pop()} {{number}}`, cwd: "~" }, values(), {
      logDir: join(home, "dispatch"),
      home,
      env: { OUT: out },
      graceMs: 2000,
    });
    expect((await waitFor(out)).argv).toEqual(["12"]);
  });

  it("says why when the program is missing, the directory is gone, or the command fails at once", async () => {
    const home = await tempHome();
    const opts = {
      logDir: join(home, "dispatch"),
      home,
      env: { OUT: join(home, "out.json"), PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      graceMs: 2000,
    };
    await expect(runDispatch({ id: "t", name: "Ghost", command: "no-such-agent-cli {{ref}}" }, values(), opts)).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/no-such-agent-cli was not found/),
    });
    await expect(runDispatch({ id: "t", name: "Lost", command: "true", cwd: "/no/such/dir" }, values(), opts)).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/does not exist/),
    });
    const failing = await argvRecorder(home, 3);
    await expect(runDispatch({ id: "t", name: "Broken", command: failing }, values(), opts)).rejects.toMatchObject({
      status: 502,
      message: expect.stringMatching(/exited with code 3: recorder says hi/),
    });
  });
});

describe("dispatch: over HTTP", () => {
  const daemons: Daemon[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.close()));
  });

  async function start() {
    const home = await tempHome();
    const store = new RecordingStore(home);
    await store.create({
      id: "abc123def4",
      number: 12,
      title: "Login button broken",
      createdAt: new Date().toISOString(),
      startedAtMs: 0,
      status: "ready",
    });
    await writeFile(settingsFile(home), JSON.stringify({ retentionDays: null }));
    const out = join(home, "out.json");
    const d = await startDaemon({ store, port: 0, log: () => {}, dispatch: { home, env: { OUT: out }, graceMs: 2000 } });
    daemons.push(d);
    const send = (method: string, path: string, body: unknown, origin?: string) =>
      fetch(`${d.url}${path}`, {
        method,
        headers: { "content-type": "application/json", ...(origin && { origin }) },
        body: JSON.stringify(body),
      });
    return { home, d, out, send, script: await argvRecorder(home) };
  }

  it("saves the panel and the targets only from Tape itself, never from the extension or another site", async () => {
    const { home, d, send, script } = await start();
    const patch = { postStopHud: { enabled: true }, dispatch: { targets: [{ name: "Recorder", command: `${script} {{ref}}` }] } };

    for (const origin of [`chrome-extension://${UNPACKED_EXTENSION_ID}`, "https://evil.example"])
      expect((await send("PUT", "/api/settings", patch, origin)).status, origin).toBe(403);
    expect(JSON.parse(await readFile(settingsFile(home), "utf8"))).toEqual({ retentionDays: null });

    expect((await send("PUT", "/api/settings", { dispatch: { targets: [{ name: "Bad", command: "{{ref}}" }] } })).status).toBe(400);

    const res = await send("PUT", "/api/settings", patch, d.url);
    expect(res.status).toBe(200);
    const view = {
      retentionDays: null,
      postStopHud: { enabled: true, focusOnStop: false },
      dispatch: { targets: [{ id: "recorder", name: "Recorder", command: `${script} {{ref}}` }] },
    };
    expect(await res.json()).toEqual(view);
    expect(await (await fetch(`${d.url}/api/settings`)).json()).toEqual(view);
    expect(JSON.parse(await readFile(settingsFile(home), "utf8"))).toEqual(view);

    // One field at a time; the rest stays.
    await send("PUT", "/api/settings", { postStopHud: { focusOnStop: true } });
    expect(JSON.parse(await readFile(settingsFile(home), "utf8")).postStopHud).toEqual({ enabled: true, focusOnStop: true });
  });

  it("runs a target for a recording with its ref, only for Tape itself", async () => {
    const { d, out, send, script } = await start();
    await send("PUT", "/api/settings", { dispatch: { targets: [{ name: "Recorder", command: `${script} {{ref}} {{note}}` }] } });

    for (const origin of [`chrome-extension://${UNPACKED_EXTENSION_ID}`, "https://evil.example"])
      expect((await send("POST", "/api/recordings/abc123def4/dispatch", { target: "recorder" }, origin)).status, origin).toBe(403);
    expect(existsSync(out)).toBe(false);

    expect((await send("POST", "/api/recordings/abc123def4/dispatch", { target: "nope" })).status).toBe(404);
    expect((await send("POST", "/api/recordings/zzzzzzzzzz/dispatch", { target: "recorder" })).status).toBe(404);

    const res = await send("POST", "/api/recordings/abc123def4/dispatch", { target: "recorder", note: "the save button" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, target: "Recorder" });
    expect((await waitFor(out)).argv).toEqual(["tape://12/login-button-broken", "the save button"]);
  });
});
