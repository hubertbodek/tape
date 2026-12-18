// Registers Tape's MCP server with coding agents: Claude Code, Codex and VS Code through their own
// CLIs, Claude Desktop, Cursor and Antigravity by editing their JSON config. Every agent gets the same stdio
// command, `/bin/sh <TAPE_HOME>/bin/tape-mcp` (launcher.ts), so a registration survives moving or
// updating Tape.app. Registrations of anything else (an older Tape's Node and entry) show as stale.
// The launcher path has a space (Application Support) and Cursor splits an args-less command on
// spaces, so every agent gets /bin/sh as the command and the launcher as its one argument.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { AgentId, AgentStatus, Connection, RemoteAgentSetup, ServerToken } from "../core/types.ts";
import { defaultLauncher, ownsLauncher, writeLauncher } from "./launcher.ts";

export type { AgentId, AgentStatus, Connection };

export const SERVER_NAME = "tape";

export interface AgentOptions {
  home?: string;
  /** Absolute path of the launcher agents run. */
  launcher?: string;
  /** Absolute path of the Node binary the launcher runs. */
  node?: string;
  /** Absolute path of the MCP server entry the launcher runs. */
  entry?: string;
  /** Whether Add may repoint an existing launcher (launcher.ts → ownsLauncher). Tests replace it. */
  ownsLauncher?: boolean;
  /** Runs a CLI; resolves with stdout or rejects. Tests replace it. */
  exec?: (file: string, args: string[], opts: { cwd: string }) => Promise<string>;
  /** Finds a CLI on this Mac. Tests replace it. */
  which?: (name: string) => string | null;
  /** Whether a /Applications app exists. Tests replace it. */
  hasApp?: (name: string) => boolean;
}

function defaultExec(file: string, args: string[], opts: { cwd: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: opts.cwd, timeout: 20_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { output: `${stdout}${stderr}`.trim() }));
      else resolve(`${stdout}${stderr}`);
    });
  });
}

/** The app starts the daemon with a short PATH, so also look where these CLIs usually install. */
function defaultWhich(home: string) {
  const extra = [
    join(home, ".local", "bin"),
    join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".npm-global", "bin"),
    join(home, ".bun", "bin"),
  ];
  return (name: string): string | null => {
    for (const dir of [...(process.env.PATH ?? "").split(delimiter), ...extra]) {
      if (!dir) continue;
      const p = join(dir, name);
      if (existsSync(p)) return p;
    }
    return null;
  };
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  // Antigravity creates its mcp_config.json empty; an empty file holds no servers yet.
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${file} is not valid JSON; fix or remove it and try again`);
  }
}

/** Writes through a temp file so a crash never leaves the agent with half a config. */
async function writeJson(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tape-${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
  await rename(tmp, file);
}

function asServer(v: unknown): { command: string; args: string[] } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as { command?: unknown; args?: unknown };
  if (typeof o.command !== "string") return undefined;
  return { command: o.command, args: Array.isArray(o.args) ? o.args.map(String) : [] };
}

export function createAgents(opts: AgentOptions = {}) {
  const home = opts.home ?? homedir();
  const defaults = defaultLauncher();
  const launcher = {
    ...defaults,
    path: opts.launcher ?? defaults.path,
    node: opts.node ?? defaults.node,
    entry: opts.entry ?? defaults.entry,
  };
  const owns = opts.ownsLauncher ?? ownsLauncher;
  const command = "/bin/sh";
  const cmdArgs = [launcher.path];
  const exec = opts.exec ?? defaultExec;
  const which = opts.which ?? defaultWhich(home);
  const hasApp =
    opts.hasApp ??
    ((name: string) => existsSync(join("/Applications", `${name}.app`)) || existsSync(join(home, "Applications", `${name}.app`)));
  const server = { command, args: cmdArgs };
  const serverJson = (extra: Record<string, unknown> = {}) => ({ ...extra, command, args: cmdArgs });

  function connection(current: { command: string; args: string[] } | undefined): Connection {
    if (!current) return "missing";
    const same = current.command === command && current.args.length === 1 && current.args[0] === launcher.path;
    return same && existsSync(launcher.path) ? "connected" : "stale";
  }

  // --- JSON-configured apps ---------------------------------------------------------------

  function jsonAgent(
    id: AgentId,
    name: string,
    app: string,
    file: string,
    key: "mcpServers" | "servers",
    afterInstall: string,
    extra: Record<string, unknown> = {},
  ) {
    return {
      async status(): Promise<AgentStatus> {
        const config = await readJson(file).catch(() => null);
        const current = asServer((config?.[key] as Record<string, unknown> | undefined)?.[SERVER_NAME]);
        return {
          id,
          name,
          installed: hasApp(app) || existsSync(dirname(file)),
          canInstall: true,
          connection: connection(current),
          current,
          afterInstall,
          manual: { kind: "json", file, text: JSON.stringify({ [key]: { [SERVER_NAME]: serverJson(extra) } }, null, 2) },
        };
      },
      async install() {
        const config = (await readJson(file)) ?? {};
        const servers = (config[key] && typeof config[key] === "object" ? config[key] : {}) as Record<string, unknown>;
        config[key] = { ...servers, [SERVER_NAME]: serverJson(extra) };
        await writeJson(file, config);
      },
    };
  }

  // --- CLI-configured agents --------------------------------------------------------------

  /** Parses `claude mcp get tape`; run from $HOME so a project's .mcp.json does not answer instead. */
  async function claudeCurrent(bin: string): Promise<{ command: string; args: string[] } | undefined> {
    let out: string;
    try {
      out = await exec(bin, ["mcp", "get", SERVER_NAME], { cwd: home });
    } catch {
      return undefined; // "No MCP server named tape"
    }
    // [ \t], not \s: with no args the Args line is empty and \s would run on into the next line.
    const command = out.match(/^[ \t]*Command:[ \t]*(.+)$/m)?.[1]?.trim();
    // Claude Code prints the args space-joined, so a path with spaces cannot be split back; keep the line.
    const args = out.match(/^[ \t]*Args:[ \t]*(.*)$/m)?.[1]?.trim();
    return command ? { command, args: args ? [args] : [] } : undefined;
  }

  /** Reads [mcp_servers.tape] from ~/.codex/config.toml. */
  async function codexCurrent(): Promise<{ command: string; args: string[] } | undefined> {
    let toml: string;
    try {
      toml = await readFile(join(home, ".codex", "config.toml"), "utf8");
    } catch {
      return undefined;
    }
    const section = toml.match(/^\[mcp_servers\.tape\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1];
    if (!section) return undefined;
    const command = section.match(/^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/m)?.[1];
    const argsRaw = section.match(/^\s*args\s*=\s*\[([^\]]*)\]/m)?.[1] ?? "";
    const args = [...argsRaw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
    return command ? { command: command.replace(/\\(.)/g, "$1"), args } : undefined;
  }

  const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  const claudeAdd = ["mcp", "add", "-s", "user", SERVER_NAME, "--", command, ...cmdArgs];
  const codexAdd = ["mcp", "add", SERVER_NAME, "--", command, ...cmdArgs];
  const vscodeJson = JSON.stringify({ name: SERVER_NAME, type: "stdio", command, args: cmdArgs });

  const vscodeFile = join(home, "Library", "Application Support", "Code", "User", "mcp.json");

  const agents: Record<AgentId, { status(): Promise<AgentStatus>; install?(): Promise<void> }> = {
    "claude-code": {
      async status() {
        const bin = which("claude");
        const current = bin ? await claudeCurrent(bin) : undefined;
        return {
          id: "claude-code",
          name: "Claude Code",
          installed: !!bin,
          canInstall: !!bin,
          connection: bin ? connection(current) : "unknown",
          current,
          afterInstall: "New Claude Code sessions can use Tape.",
          manual: { kind: "command", text: `claude ${claudeAdd.map(quote).join(" ")}` },
        };
      },
      async install() {
        const bin = which("claude");
        if (!bin) throw new Error("Claude Code is not installed");
        await exec(bin, ["mcp", "remove", "-s", "user", SERVER_NAME], { cwd: home }).catch(() => {});
        await exec(bin, claudeAdd, { cwd: home });
      },
    },
    "claude-desktop": jsonAgent(
      "claude-desktop",
      "Claude Desktop",
      "Claude",
      join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      "mcpServers",
      "Quit and reopen Claude to load Tape.",
    ),
    codex: {
      async status() {
        const bin = which("codex");
        const current = await codexCurrent();
        return {
          id: "codex",
          name: "Codex",
          installed: !!bin,
          canInstall: !!bin,
          connection: connection(current),
          current,
          afterInstall: "New Codex sessions can use Tape.",
          manual: { kind: "command", text: `codex ${codexAdd.map(quote).join(" ")}` },
        };
      },
      async install() {
        const bin = which("codex");
        if (!bin) throw new Error("Codex is not installed");
        await exec(bin, ["mcp", "remove", SERVER_NAME], { cwd: home }).catch(() => {});
        await exec(bin, codexAdd, { cwd: home });
      },
    },
    cursor: jsonAgent(
      "cursor",
      "Cursor",
      "Cursor",
      join(home, ".cursor", "mcp.json"),
      "mcpServers",
      "Cursor picks it up in Settings → MCP; restart Cursor if it does not.",
    ),
    // Antigravity's global MCP config (the IDE and the app share it): Manage MCP Servers → View raw config.
    antigravity: jsonAgent(
      "antigravity",
      "Antigravity",
      "Antigravity",
      join(home, ".gemini", "config", "mcp_config.json"),
      "mcpServers",
      "Refresh Manage MCP Servers in Antigravity, or restart it, to load Tape.",
    ),
    vscode: {
      async status() {
        const bin = which("code");
        const config = await readJson(vscodeFile).catch(() => null);
        const current = asServer((config?.servers as Record<string, unknown> | undefined)?.[SERVER_NAME]);
        return {
          id: "vscode",
          name: "VS Code",
          installed: !!bin || hasApp("Visual Studio Code"),
          canInstall: !!bin,
          connection: connection(current),
          current,
          afterInstall: "Use it from Copilot Chat in agent mode.",
          manual: { kind: "command", text: `code --add-mcp ${quote(vscodeJson)}` },
        };
      },
      async install() {
        const bin = which("code");
        if (!bin)
          throw new Error(
            "The `code` command is not installed (VS Code → Command Palette → Shell Command: Install 'code' command in PATH)",
          );
        await exec(bin, ["--add-mcp", vscodeJson], { cwd: home });
      },
    },
    other: {
      async status() {
        return {
          id: "other",
          name: "Other agents",
          installed: true,
          canInstall: false,
          connection: "unknown",
          manual: { kind: "json", text: JSON.stringify({ mcpServers: { [SERVER_NAME]: serverJson() } }, null, 2) },
        };
      },
    },
  };

  return {
    server,
    ids: Object.keys(agents) as AgentId[],
    async list(): Promise<AgentStatus[]> {
      return Promise.all(Object.values(agents).map((a) => a.status()));
    },
    async status(id: string): Promise<AgentStatus | null> {
      return id in agents ? agents[id as AgentId].status() : null;
    },
    /** Registers Tape with the agent and returns its new status. */
    async install(id: string): Promise<AgentStatus> {
      const agent = agents[id as AgentId];
      if (!agent) throw Object.assign(new Error(`unknown agent ${id}`), { status: 404 });
      if (!agent.install) throw Object.assign(new Error(`${id} has no automatic install; use the manual steps`), { status: 400 });
      try {
        // Only a daemon that owns the launcher repoints it; any other writes it only when it is missing.
        if (owns || !existsSync(launcher.path)) await writeLauncher(launcher);
        await agent.install();
      } catch (err) {
        const output = (err as { output?: string }).output;
        throw Object.assign(new Error(output || (err as Error).message), { status: 500 });
      }
      return agent.status();
    },
  };
}

export type Agents = ReturnType<typeof createAgents>;

const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * How each agent on another machine reaches a Tape Server: remote MCP (Streamable HTTP) at <url>/mcp with the read
 * token as a bearer header. One ready command or config per agent, the URL and token filled in.
 */
export function remoteAgentSetup(url: string, token: ServerToken & { secret: string }): RemoteAgentSetup {
  const mcp = `${url.replace(/\/+$/, "")}/mcp`;
  const auth = `Bearer ${token.secret}`;
  const headers = { Authorization: auth };
  const json = (v: unknown) => JSON.stringify(v, null, 2);
  return {
    token,
    url: mcp,
    agents: [
      {
        id: "claude-code",
        name: "Claude Code",
        manual: {
          kind: "command",
          text: `claude mcp add -s user --transport http ${SERVER_NAME} ${shellQuote(mcp)} --header ${shellQuote(`Authorization: ${auth}`)}`,
        },
      },
      {
        id: "codex",
        name: "Codex",
        manual: {
          kind: "toml",
          file: "~/.codex/config.toml",
          text: `[mcp_servers.${SERVER_NAME}]\nurl = ${JSON.stringify(mcp)}\nhttp_headers = { Authorization = ${JSON.stringify(auth)} }\n`,
        },
      },
      {
        id: "cursor",
        name: "Cursor",
        manual: { kind: "json", file: "~/.cursor/mcp.json", text: json({ mcpServers: { [SERVER_NAME]: { url: mcp, headers } } }) },
      },
      {
        id: "vscode",
        name: "VS Code",
        manual: {
          kind: "command",
          text: `code --add-mcp ${shellQuote(JSON.stringify({ name: SERVER_NAME, type: "http", url: mcp, headers }))}`,
        },
      },
      {
        id: "antigravity",
        name: "Antigravity",
        manual: {
          kind: "json",
          file: "~/.gemini/config/mcp_config.json",
          text: json({ mcpServers: { [SERVER_NAME]: { serverUrl: mcp, headers } } }),
        },
      },
      {
        // Claude Desktop's config starts local servers only; mcp-remote bridges to an HTTP one.
        id: "claude-desktop",
        name: "Claude Desktop",
        manual: {
          kind: "json",
          file: "claude_desktop_config.json",
          text: json({
            mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "mcp-remote", mcp, "--header", `Authorization:${auth}`] } },
          }),
        },
      },
      {
        id: "other",
        name: "Other agents",
        manual: { kind: "json", text: json({ mcpServers: { [SERVER_NAME]: { type: "http", url: mcp, headers } } }) },
      },
    ],
  };
}
