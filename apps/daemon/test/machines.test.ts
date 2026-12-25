// Agents on other machines, end to end: a daemon on a temp library, its remote listener as `tailscale serve` would call
// it, and a real MCP client with a machine's token. Tailscale is the one stand-in: a fake that keeps what is served.
import { copyFile, readFile, stat } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RecordingStore } from "../src/core/store.ts";
import type { MachineSetup, MachinesView } from "../src/core/types.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { parseStatus, parseTarget, TailscaleError, type Tailscale, type TailscaleStatus } from "../src/daemon/tailscale.ts";
import { sampleEvents, silentVideo, tempHome } from "./helpers.ts";

const PEERS = [
  { name: "linux-box", os: "linux", online: true },
  { name: "old-laptop", os: "macOS", online: false },
];

function fakeTailscale() {
  const served = new Map<number, { scheme: string; target: string }>();
  const net: TailscaleStatus = { state: "ready", host: "mac.tail1234.ts.net", https: true, peers: PEERS };
  const fake = {
    served,
    net,
    fail: null as Error | null,
    status: async () => ({ ...net }),
    target: async (port: number) => served.get(port)?.target ?? null,
    serve: async (port: number, scheme: "http" | "https", target: string) => {
      if (fake.fail) throw fake.fail;
      served.set(port, { scheme, target });
    },
    unserve: async (port: number) => void served.delete(port),
  } satisfies Tailscale & Record<string, unknown>;
  return fake;
}

type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };

describe("agents on other machines", () => {
  let home: string;
  let daemon: Daemon;
  let tailscale: ReturnType<typeof fakeTailscale>;
  const start = (machinesPort = 0) =>
    startDaemon({
      store: new RecordingStore(home),
      port: 0,
      process: { transcribe: false },
      flushMs: 0,
      log: () => {},
      tailscale,
      machinesPort,
    });
  beforeEach(async () => {
    home = await tempHome();
    tailscale = fakeTailscale();
    daemon = await start();
  });
  afterEach(async () => daemon.close());

  const call = (path: string, method = "GET", body?: unknown) =>
    fetch(`${daemon.url}${path}`, {
      method,
      ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  const view = async () => (await (await call("/api/machines")).json()) as MachinesView;
  const add = async (name: string) => {
    const res = await call("/api/machines", "POST", { name });
    expect(res.status).toBe(201);
    return (await res.json()) as MachineSetup;
  };
  /** The token as the user gets it: inside the ready command. */
  const tokenOf = (setup: MachineSetup) => setup.agents.find((a) => a.id === "claude-code")!.manual.text.match(/tape-[0-9a-f]{64}/)![0];
  const local = () => [...tailscale.served.values()][0]!.target;
  const agent = async (token: string) => {
    const client = new Client({ name: "remote-agent", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${local()}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    );
    return client;
  };
  const tool = async (client: Client, name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as ToolResult;
  const textOf = (r: ToolResult) => r.content.map((c) => c.text ?? "").join("\n");

  async function begin(title: string) {
    const res = await call("/api/recordings", "POST", { title, startedAtMs: Date.now() });
    const rec = (await res.json()) as { id: string; number: number; startedAtMs: number; videoPath: string };
    await call(`/api/recordings/${rec.id}/events`, "POST", {
      events: sampleEvents(rec.startedAtMs),
      source: { id: "ext1", name: "Chromium", kind: "chromium" },
    });
    return rec;
  }
  async function finish(rec: { id: string; startedAtMs: number; videoPath: string }) {
    await copyFile(silentVideo(), rec.videoPath);
    await call(`/api/recordings/${rec.id}/stop`, "POST", { startedAtMs: rec.startedAtMs });
    expect((await daemon.processed(rec.id)).status).toBe("ready");
  }

  it("opens nothing until a machine is added, and closes it with the last one", async () => {
    expect(await view()).toEqual({ machines: [], route: { state: "ready" }, peers: PEERS });
    expect(tailscale.served.size).toBe(0);

    const setup = await add("linux-box");
    const [port, { scheme, target }] = [...tailscale.served.entries()][0]!;
    expect(scheme).toBe("https");
    expect(target).toBe(`http://127.0.0.1:${port}`);
    expect(setup.url).toBe(`https://mac.tail1234.ts.net:${port}/mcp`);
    expect((await view()).route).toEqual({ state: "ready", url: setup.url });

    expect((await call(`/api/machines/${setup.machine.id}`, "DELETE")).status).toBe(200);
    expect(tailscale.served.size).toBe(0);
    await expect(fetch(`${target}/mcp`, { method: "POST" })).rejects.toThrow();
    expect((await view()).machines).toEqual([]);
  });

  it("gives an agent the same recording under the same ref, without save_frames", async () => {
    const rec = await begin("Save settings fails");
    await finish(rec);
    const client = await agent(tokenOf(await add("linux-box")));
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).toContain("get_recording");
    expect(tools.map((t) => t.name)).not.toContain("save_frames");
    expect(JSON.stringify(tools)).not.toContain("save_frames");
    expect(client.getInstructions()).toContain("another machine than yours");

    const overview = textOf(await tool(client, "get_recording", { recording: `tape://${rec.number}` }));
    expect(overview).toContain("Save settings fails");
    expect(overview).toContain("POST /api/settings → 500");
    const frames = await tool(client, "get_frames", { recording: `tape://${rec.number}` });
    expect(frames.content.some((c) => c.type === "image")).toBe(true);
    await client.close();
    expect((await view()).machines[0]!.lastUsedAt).toBeDefined();
  });

  it("keeps the running recording out of reach until it stops, in every tool", async () => {
    const done = await begin("Finished one");
    await finish(done);
    const live = await begin("Running now");
    const client = await agent(tokenOf(await add("linux-box")));

    for (const ref of [`tape://${live.number}`, `tape://r/${live.id}`, live.id]) {
      for (const name of ["get_recording", "get_network", "get_console", "get_events", "get_frames", "get_transcript"]) {
        const r = await tool(client, name, { recording: ref });
        expect(r.isError, `${name} ${ref}`).toBe(true);
        expect(textOf(r), `${name} ${ref}`).toContain("still in progress");
      }
    }
    expect(textOf(await tool(client, "list_recordings", {}))).not.toContain("Running now");
    expect(textOf(await tool(client, "search_recordings", { query: "Running now" }))).not.toContain(live.id);
    expect(textOf(await tool(client, "get_recording", { recording: "tape://latest" }))).toContain("Finished one");
    await expect(client.readResource({ uri: `tape://${live.number}` })).rejects.toThrow(/still in progress/);

    await finish(live);
    expect(textOf(await tool(client, "get_recording", { recording: `tape://${live.number}` }))).toContain("Running now");
    await client.close();
  });

  it("answers POST /mcp with a machine's token, and nothing else", async () => {
    const token = tokenOf(await add("linux-box"));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const auth = { authorization: `Bearer ${token}` };
    const status = async (path: string, init: RequestInit) => (await fetch(`${local()}${path}`, init)).status;
    const json = { "content-type": "application/json", accept: "application/json, text/event-stream" };

    expect(await status("/mcp", { method: "POST", headers: { ...json, ...auth }, body })).toBe(200);
    expect(await status("/mcp", { method: "POST", headers: json, body })).toBe(401);
    expect(await status("/mcp", { method: "POST", headers: { ...json, authorization: `Bearer tape-${"0".repeat(64)}` }, body })).toBe(401);
    // A page open on the other machine must not reach it, even one that got hold of a token.
    expect(await status("/mcp", { method: "POST", headers: { ...json, ...auth, origin: "https://evil.example" }, body })).toBe(403);
    expect(await status("/mcp", { headers: auth })).toBe(405);
    expect(await status("/mcp", { method: "POST", headers: { ...json, ...auth }, body: "{" })).toBe(400);
    expect(await status("/mcp", { method: "POST", headers: { ...json, ...auth }, body: "x".repeat(1024 * 1024 + 1) })).toBe(413);
    // The daemon's own API is on another port; none of it answers here.
    for (const path of ["/", "/api/health", "/api/recordings", "/api/machines", "/api/shutdown"]) {
      expect(await status(path, { headers: auth }), path).toBe(404);
      expect(await status(path, {}), path).toBe(401);
    }
  });

  it("refuses a removed machine at once and leaves the others connected", async () => {
    const first = await add("linux-box");
    const second = await add("Build box");
    const client = await agent(tokenOf(first));
    await client.listTools();

    await call(`/api/machines/${first.machine.id}`, "DELETE");
    await expect(client.listTools()).rejects.toThrow();
    const other = await agent(tokenOf(second));
    expect((await other.listTools()).tools.length).toBeGreaterThan(0);
    await other.close();
    expect((await call(`/api/machines/${first.machine.id}`, "DELETE")).status).toBe(404);
  });

  it("stores only a hash of the token, in a file only the user reads", async () => {
    const token = tokenOf(await add("linux-box"));
    const file = join(home, "machines.json");
    expect(await readFile(file, "utf8")).not.toContain(token);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(await view())).not.toMatch(/hash|tape-[0-9a-f]{64}/);
    const diagnostics = await (await call("/api/diagnostics")).text();
    expect(diagnostics).toContain("Remote machines: 1 (ready, port");
    expect(diagnostics).not.toContain("linux-box");
    expect(diagnostics).not.toContain("tail1234");
  });

  it("takes its address away when it quits, and comes back on the same one", async () => {
    const setup = await add("linux-box");
    await daemon.close();
    expect(tailscale.served.size).toBe(0);

    daemon = await start();
    expect((await view()).route).toEqual({ state: "ready", url: setup.url });
    const client = await agent(tokenOf(setup));
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });

  it("puts the address back when Tailscale was stopped or reset meanwhile", async () => {
    const setup = await add("linux-box");
    tailscale.served.clear();
    tailscale.net.state = "stopped";
    expect((await view()).route).toEqual({ state: "stopped" });
    tailscale.net.state = "ready";
    expect((await view()).route).toEqual({ state: "ready", url: setup.url });
    expect(tailscale.served.size).toBe(1);
  });

  it("never takes a port another service has, in Tailscale or on this Mac", async () => {
    const taken = createHttpServer().listen(0, "127.0.0.1");
    await new Promise((r) => taken.once("listening", r));
    const port = (taken.address() as AddressInfo).port;
    tailscale.served.set(port + 1, { scheme: "https", target: "http://127.0.0.1:3000" });
    await daemon.close();
    daemon = await start(port);
    try {
      const setup = await add("linux-box");
      const mine = Number(new URL(setup.url).port);
      expect(mine).toBeGreaterThan(port + 1);

      // Saved in the agents' configs, so it is that port or none; and the other service keeps it.
      await daemon.close();
      tailscale.served.set(mine, { scheme: "https", target: "http://127.0.0.1:4000" });
      daemon = await start(port);
      const { route } = await view();
      expect(route.state).toBe("failed");
      expect(route.error).toContain(`Another service uses port ${mine}`);
      await call(`/api/machines/${setup.machine.id}`, "DELETE");
      expect(tailscale.served.get(mine)!.target).toBe("http://127.0.0.1:4000");
      expect(tailscale.served.get(port + 1)!.target).toBe("http://127.0.0.1:3000");
    } finally {
      taken.close();
    }
  });

  it("adds nobody when this Mac cannot be reached, and says why", async () => {
    const refused = async () => {
      const res = await call("/api/machines", "POST", { name: "linux-box" });
      expect(res.status).toBe(409);
      return (await res.json()) as { error: string; link?: string };
    };
    tailscale.net.state = "missing";
    expect((await refused()).error).toBe("Tailscale is not installed on this Mac.");
    tailscale.net.state = "stopped";
    expect((await refused()).error).toBe("Tailscale is not running on this Mac.");
    tailscale.net.state = "ready";
    tailscale.fail = new TailscaleError(
      "Tailscale needs your approval to give Tape an address.",
      "https://login.tailscale.com/f/serve?node=x",
    );
    expect(await refused()).toEqual({
      error: "Tailscale needs your approval to give Tape an address.",
      link: "https://login.tailscale.com/f/serve?node=x",
    });
    expect((await view()).machines).toEqual([]);
    tailscale.fail = null;
    await add("linux-box");
  });

  it("wants a name, once each", async () => {
    expect((await call("/api/machines", "POST", { name: "  " })).status).toBe(400);
    await add("linux-box");
    expect((await call("/api/machines", "POST", { name: "Linux-Box" })).status).toBe(409);
  });

  it("uses HTTP inside the network when it has no certificates", async () => {
    tailscale.net.https = false;
    expect((await add("linux-box")).url).toMatch(/^http:\/\/mac\.tail1234\.ts\.net:\d+\/mcp$/);
  });
});

describe("tailscale's answers", () => {
  it("lists computers, the ones online first, without phones", () => {
    const status = parseStatus({
      BackendState: "Running",
      Self: { DNSName: "mac.tail1234.ts.net." },
      CertDomains: ["mac.tail1234.ts.net"],
      Peer: {
        a: { HostName: "localhost", DNSName: "iphone.tail1234.ts.net.", OS: "iOS", Online: true },
        b: { HostName: "Studio", DNSName: "studio.tail1234.ts.net.", OS: "macOS", Online: false },
        c: { HostName: "box", DNSName: "box.tail1234.ts.net.", OS: "linux", Online: true },
      },
    });
    expect(status).toEqual({
      state: "ready",
      host: "mac.tail1234.ts.net",
      https: true,
      peers: [
        { name: "box", os: "linux", online: true },
        { name: "studio", os: "macOS", online: false },
      ],
    });
    expect(parseStatus({ BackendState: "NeedsLogin", Self: {} }).state).toBe("stopped");
    expect(parseStatus({ BackendState: "Running", Self: { DNSName: "mac.x.ts.net." }, Peer: null, CertDomains: null })).toMatchObject({
      state: "ready",
      https: false,
      peers: [],
    });
  });

  it("knows who a port forwards to", () => {
    const serve = {
      TCP: { "443": { HTTPS: true }, "9000": { TCPForward: "127.0.0.1:9000" } },
      Web: { "mac.x.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } } },
    };
    expect(parseTarget(serve, 443)).toBe("http://127.0.0.1:3773");
    expect(parseTarget(serve, 9000)).toBe("another service");
    expect(parseTarget(serve, 47824)).toBeNull();
    expect(parseTarget({}, 443)).toBeNull();
    expect(parseTarget(null, 443)).toBeNull();
  });
});
