import { execFile } from "node:child_process";
import { access, constants, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgents, type AgentOptions } from "../src/daemon/agents.ts";
import { writeLauncher } from "../src/daemon/launcher.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { RecordingStore } from "../src/core/store.ts";

const NODE = "/opt/node/bin/node";
const ENTRY = "/repo/apps/daemon/src/mcp/main.ts";

let home: string;
/** The launcher path agents register, inside the test's home. */
let LAUNCHER: string;
let calls: { file: string; args: string[]; cwd: string }[];
let claudeGet: string | null; // what `claude mcp get tape` prints; null = not registered

function options(extra: Partial<AgentOptions> = {}): AgentOptions {
  return {
    home,
    launcher: LAUNCHER,
    node: NODE,
    entry: ENTRY,
    which: (name) => (["claude", "codex", "code"].includes(name) ? `/bin/${name}` : null),
    hasApp: () => true,
    exec: async (file, args, opts) => {
      calls.push({ file, args, cwd: opts.cwd });
      if (file === "/bin/claude" && args[1] === "get") {
        if (claudeGet == null) throw Object.assign(new Error("exit 1"), { output: 'No MCP server named "tape"' });
        return claudeGet;
      }
      return "";
    },
    ...extra,
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "tape-agents-"));
  LAUNCHER = join(home, "Application Support", "Tape", "bin", "tape-mcp");
  calls = [];
  claudeGet = null;
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("agents", () => {
  it("adds Tape to Cursor's mcp.json and keeps the servers already there", async () => {
    const file = join(home, ".cursor", "mcp.json");
    await mkdir(join(home, ".cursor"));
    await writeFile(file, JSON.stringify({ mcpServers: { other: { command: "x" } }, theme: "dark" }));
    const agents = createAgents(options());

    expect((await agents.status("cursor"))!.connection).toBe("missing");
    const status = await agents.install("cursor");

    expect(status.connection).toBe("connected");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      mcpServers: { other: { command: "x" }, tape: { command: "/bin/sh", args: [LAUNCHER] } },
      theme: "dark",
    });
  });

  it("creates Claude Desktop's config when there is none", async () => {
    const agents = createAgents(options());
    await agents.install("claude-desktop");
    const file = join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcpServers: { tape: { command: "/bin/sh", args: [LAUNCHER] } } });
  });

  it("reports a registration of Node and an MCP entry, as older Tapes made, as stale; Update registers the launcher", async () => {
    await mkdir(join(home, ".cursor"));
    await writeFile(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { tape: { command: NODE, args: [ENTRY] } } }));
    const agents = createAgents(options());
    const status = await agents.status("cursor");
    expect(status!.connection).toBe("stale");
    expect(status!.current).toEqual({ command: NODE, args: [ENTRY] });
    expect((await agents.install("cursor")).connection).toBe("connected");
  });

  it("writes the launcher before registering it, and reports a registration whose launcher is gone as stale", async () => {
    await mkdir(join(home, ".cursor"));
    await writeFile(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { tape: { command: "/bin/sh", args: [LAUNCHER] } } }));
    const agents = createAgents(options());
    expect((await agents.status("cursor"))!.connection).toBe("stale");

    expect((await agents.install("cursor")).connection).toBe("connected");
    await access(LAUNCHER, constants.X_OK);
    expect(await readFile(LAUNCHER, "utf8")).toContain(`exec '${NODE}' '${ENTRY}' "$@"`);
  });

  it("leaves an existing launcher alone when Add runs in a daemon that does not own it", async () => {
    await writeLauncher({ path: LAUNCHER, node: NODE, entry: "/Applications/Tape.app/mcp.mjs" });
    const before = await readFile(LAUNCHER, "utf8");
    await createAgents(options({ ownsLauncher: false, entry: "/worktree/apps/daemon/src/mcp/main.ts" })).install("cursor");
    expect(await readFile(LAUNCHER, "utf8")).toBe(before);
    await createAgents(options({ ownsLauncher: true })).install("cursor");
    expect(await readFile(LAUNCHER, "utf8")).toContain(ENTRY);
  });

  it("adds Tape to Antigravity's mcp_config.json, which Antigravity creates empty", async () => {
    const file = join(home, ".gemini", "config", "mcp_config.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "");
    const agents = createAgents(options({ hasApp: () => false }));

    const before = await agents.status("antigravity");
    expect(before).toMatchObject({ installed: true, canInstall: true, connection: "missing" });
    expect(before!.manual).toMatchObject({ kind: "json", file });

    expect((await agents.install("antigravity")).connection).toBe("connected");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcpServers: { tape: { command: "/bin/sh", args: [LAUNCHER] } } });
  });

  it("refuses to overwrite a config that is not valid JSON", async () => {
    await mkdir(join(home, ".cursor"));
    await writeFile(join(home, ".cursor", "mcp.json"), "{ nope");
    await expect(createAgents(options()).install("cursor")).rejects.toThrow(/not valid JSON/);
    expect(await readFile(join(home, ".cursor", "mcp.json"), "utf8")).toBe("{ nope");
  });

  it("registers with Claude Code at user scope, from the home directory, replacing an old entry", async () => {
    const agents = createAgents(options());
    expect((await agents.status("claude-code"))!.connection).toBe("missing");

    // What `claude mcp get tape` prints; Args is the launcher path, space included, on one line.
    claudeGet = `tape:\n  Scope: User config (available in all your projects)\n  Status: ✓ Connected\n  Type: stdio\n  Command: /bin/sh\n  Args: ${LAUNCHER}\n  Environment:\n\nTo remove this server, run: claude mcp remove "tape" -s user\n`;
    const status = await agents.install("claude-code");

    const writes = calls.filter((c) => c.args[1] !== "get");
    expect(writes).toEqual([
      { file: "/bin/claude", args: ["mcp", "remove", "-s", "user", "tape"], cwd: home },
      { file: "/bin/claude", args: ["mcp", "add", "-s", "user", "tape", "--", "/bin/sh", LAUNCHER], cwd: home },
    ]);
    expect(status.connection).toBe("connected");
    expect(status.manual.text).toBe(`claude mcp add -s user tape -- /bin/sh '${LAUNCHER}'`);
  });

  it("reads Codex's registration from config.toml", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(
      join(home, ".codex", "config.toml"),
      `model = "x"\n\n[mcp_servers.tape]\ncommand = "/bin/sh"\nargs = ["${LAUNCHER}"]\n\n[mcp_servers.tape.env]\nA = "1"\n\n[mcp_servers.other]\ncommand = "y"\n`,
    );
    await writeLauncher({ path: LAUNCHER, node: NODE, entry: ENTRY });
    const status = await createAgents(options()).status("codex");
    expect(status!.connection).toBe("connected");
    expect(status!.current).toEqual({ command: "/bin/sh", args: [LAUNCHER] });
  });

  it("reads an empty Args line from Claude Code as no args, not as the line after it", async () => {
    await writeLauncher({ path: LAUNCHER, node: NODE, entry: ENTRY });
    claudeGet = `tape:\n  Type: stdio\n  Command: ${LAUNCHER}\n  Args: \n  Environment:\n`;
    const status = await createAgents(options()).status("claude-code");
    expect(status!.current).toEqual({ command: LAUNCHER, args: [] });
    expect(status!.connection).toBe("stale");
  });

  it("cannot install agents whose CLI is missing, and still shows manual steps", async () => {
    const agents = createAgents(options({ which: () => null }));
    const status = await agents.status("claude-code");
    expect(status).toMatchObject({ installed: false, canInstall: false, connection: "unknown" });
    await expect(agents.install("claude-code")).rejects.toThrow(/not installed/);
    await expect(agents.install("other")).rejects.toThrow(/manual/);
  });
});

describe("agents over HTTP", () => {
  let daemon: Daemon;
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "tape-agents-store-"));
    daemon = await startDaemon({ store: new RecordingStore(root), port: 0, log: () => {}, agents: options() });
  });
  afterEach(async () => {
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  });

  it("lists agents and installs one; other sites cannot", async () => {
    const list = (await (await fetch(`${daemon.url}/api/agents`)).json()) as { server: unknown; agents: { id: string }[] };
    expect(list.server).toEqual({ command: "/bin/sh", args: [LAUNCHER] });
    expect(list.agents.map((a) => a.id)).toEqual(["claude-code", "claude-desktop", "codex", "cursor", "antigravity", "vscode", "other"]);

    const evil = await fetch(`${daemon.url}/api/agents/cursor/install`, { method: "POST", headers: { origin: "https://evil.example" } });
    expect(evil.status).toBe(403);

    const ok = await fetch(`${daemon.url}/api/agents/cursor/install`, { method: "POST" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { connection: string }).connection).toBe("connected");
  });
});

describe("MCP launcher", () => {
  const run = (file: string, args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) =>
      execFile(file, args, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: `${stdout}${stderr}` })),
    );

  it("keeps one path while the Tape it runs moves, and says so when that Tape is gone", async () => {
    const app = (dir: string) => join(home, dir, "Tape.app", "mcp.mjs");
    for (const dir of ["Down'loads", "Applications"]) {
      await mkdir(dirname(app(dir)), { recursive: true });
      await writeFile(app(dir), `console.log(${JSON.stringify(dir)}, process.argv.slice(2).join(","));`);
    }

    expect(await writeLauncher({ path: LAUNCHER, node: process.execPath, entry: app("Down'loads") })).toBe(true);
    expect(await run(LAUNCHER, ["a b", "c"])).toEqual({ code: 0, out: "Down'loads a b,c\n" });
    expect(await writeLauncher({ path: LAUNCHER, node: process.execPath, entry: app("Down'loads") })).toBe(false);

    await writeLauncher({ path: LAUNCHER, node: process.execPath, entry: app("Applications") });
    expect(await run(LAUNCHER, [])).toEqual({ code: 0, out: "Applications \n" });

    await rm(join(home, "Applications"), { recursive: true });
    const gone = await run(LAUNCHER, []);
    expect(gone.code).toBe(1);
    expect(gone.out).toMatch(/Tape moved or was removed/);
  });
});

it("gives the MCP server the daemon's TAPE_* values unless the agent sets its own", async () => {
  const entry = join(home, "env.mjs");
  await writeFile(entry, `console.log(process.env.TAPE_HOME, process.env.TAPE_URL);`);
  await writeLauncher({ path: LAUNCHER, node: process.execPath, entry, env: { TAPE_HOME: "/run's home", TAPE_URL: "http://localhost:1" } });
  const out = (env: Record<string, string>) =>
    new Promise<string>((resolve) => execFile(LAUNCHER, [], { env: { PATH: "/usr/bin:/bin", ...env } }, (_e, stdout) => resolve(stdout)));
  expect(await out({})).toBe("/run's home http://localhost:1\n");
  expect(await out({ TAPE_HOME: "/agent" })).toBe("/agent http://localhost:1\n");
});
