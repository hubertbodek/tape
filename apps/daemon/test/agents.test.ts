import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgents, type AgentOptions } from "../src/daemon/agents.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { RecordingStore } from "../src/core/store.ts";

const NODE = "/opt/node/bin/node";
const ENTRY = "/repo/apps/daemon/src/mcp/main.ts";

let home: string;
let calls: { file: string; args: string[]; cwd: string }[];
let claudeGet: string | null; // what `claude mcp get tape` prints; null = not registered

function options(extra: Partial<AgentOptions> = {}): AgentOptions {
  return {
    home,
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
      mcpServers: { other: { command: "x" }, tape: { command: NODE, args: [ENTRY] } },
      theme: "dark",
    });
  });

  it("creates Claude Desktop's config when there is none", async () => {
    const agents = createAgents(options());
    await agents.install("claude-desktop");
    const file = join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcpServers: { tape: { command: NODE, args: [ENTRY] } } });
  });

  it("reports a registration pointing at another checkout as stale", async () => {
    await mkdir(join(home, ".cursor"));
    await writeFile(
      join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { tape: { command: NODE, args: ["/old/src/mcp/main.ts"] } } }),
    );
    const status = await createAgents(options()).status("cursor");
    expect(status!.connection).toBe("stale");
    expect(status!.current).toEqual({ command: NODE, args: ["/old/src/mcp/main.ts"] });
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

    claudeGet = `tape:\n  Scope: User config\n  Type: stdio\n  Command: ${NODE}\n  Args: ${ENTRY}\n`;
    const status = await agents.install("claude-code");

    const writes = calls.filter((c) => c.args[1] !== "get");
    expect(writes).toEqual([
      { file: "/bin/claude", args: ["mcp", "remove", "-s", "user", "tape"], cwd: home },
      { file: "/bin/claude", args: ["mcp", "add", "-s", "user", "tape", "--", NODE, ENTRY], cwd: home },
    ]);
    expect(status.connection).toBe("connected");
    expect(status.manual.text).toBe(`claude mcp add -s user tape -- ${NODE} ${ENTRY}`);
  });

  it("reads Codex's registration from config.toml", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(
      join(home, ".codex", "config.toml"),
      `model = "x"\n\n[mcp_servers.tape]\ncommand = "${NODE}"\nargs = ["${ENTRY}"]\n\n[mcp_servers.tape.env]\nA = "1"\n\n[mcp_servers.other]\ncommand = "y"\n`,
    );
    const status = await createAgents(options()).status("codex");
    expect(status!.connection).toBe("connected");
    expect(status!.current).toEqual({ command: NODE, args: [ENTRY] });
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
    expect(list.server).toEqual({ command: NODE, args: [ENTRY] });
    expect(list.agents.map((a) => a.id)).toEqual(["claude-code", "claude-desktop", "codex", "cursor", "vscode", "other"]);

    const evil = await fetch(`${daemon.url}/api/agents/cursor/install`, { method: "POST", headers: { origin: "https://evil.example" } });
    expect(evil.status).toBe(403);

    const ok = await fetch(`${daemon.url}/api/agents/cursor/install`, { method: "POST" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { connection: string }).connection).toBe("connected");
  });
});
