// Tape's use of the user's Tailscale: who is in their network, and `tailscale serve`, which gives one port of this Mac an
// address that only their own devices reach. Tape never opens a port on the network itself. The CLI is asked each time:
// Tailscale can be installed, signed in or stopped while the daemon runs.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { findTool } from "../core/media.ts";
import type { TailnetPeer } from "../core/types.ts";

const APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const TIMEOUT_MS = 10_000;

export interface TailscaleStatus {
  state: "ready" | "missing" | "stopped";
  /** This Mac's name in the network, e.g. macbook.tail1234.ts.net. */
  host?: string;
  /** The network hands out certificates, so `serve` can speak HTTPS. */
  https?: boolean;
  peers: TailnetPeer[];
}

export interface Tailscale {
  status(): Promise<TailscaleStatus>;
  /** What `serve` forwards the port to; null when the port is free. */
  target(port: number): Promise<string | null>;
  serve(port: number, scheme: "http" | "https", target: string): Promise<void>;
  unserve(port: number, scheme: "http" | "https"): Promise<void>;
}

/** Serve is off for the network, or needs something else only the user can do; `link` is where Tailscale sends them. */
export class TailscaleError extends Error {
  readonly link?: string;
  constructor(message: string, link?: string) {
    super(message);
    this.name = "TailscaleError";
    if (link) this.link = link;
  }
}

interface RawPeer {
  HostName?: string;
  DNSName?: string;
  OS?: string;
  Online?: boolean;
}

/** Phones and tablets run no coding agent. */
const NO_AGENTS = new Set(["ios", "android", "tvos"]);

export function parseStatus(raw: unknown): TailscaleStatus {
  const s = raw as { BackendState?: string; Self?: RawPeer; Peer?: Record<string, RawPeer> | null; CertDomains?: string[] | null };
  const host = s.Self?.DNSName?.replace(/\.$/, "");
  if (s.BackendState !== "Running" || !host) return { state: "stopped", peers: [] };
  const peers = Object.values(s.Peer ?? {})
    .filter((p) => !NO_AGENTS.has((p.OS ?? "").toLowerCase()))
    .map((p) => ({ name: p.DNSName?.split(".")[0] || p.HostName || "", os: p.OS ?? "", online: !!p.Online }))
    .filter((p) => p.name)
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  return { state: "ready", host, https: !!s.CertDomains?.includes(host), peers };
}

export function parseTarget(raw: unknown, port: number): string | null {
  const s = raw as {
    TCP?: Record<string, unknown> | null;
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> | null;
  } | null;
  const web = Object.entries(s?.Web ?? {}).find(([host]) => host.endsWith(`:${port}`));
  if (web) return web[1].Handlers?.["/"]?.Proxy ?? "another service";
  return s?.TCP?.[port] ? "another service" : null;
}

/** The CLI on PATH, or the one inside the Mac App Store and standalone apps. */
function findCli(): string | null {
  const cli = findTool("tailscale", "TAPE_TAILSCALE");
  if (cli !== "tailscale") return existsSync(cli) ? cli : null;
  return existsSync(APP_CLI) ? APP_CLI : null;
}

export function createTailscale(cli: () => string | null = findCli): Tailscale {
  const run = (args: string[]) =>
    new Promise<string>((resolve, reject) => {
      const bin = cli();
      if (!bin) return reject(new TailscaleError("Tailscale is not installed on this Mac."));
      // The app's binary opens its window unless told it is the CLI. SIGKILL: when serve is off for the network, the CLI
      // prints a link and waits for the user for as long as it runs.
      const opts = { timeout: TIMEOUT_MS, killSignal: "SIGKILL" as const, env: { ...process.env, TAILSCALE_BE_CLI: "1" } };
      execFile(bin, args, { ...opts, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const said = `${stderr}\n${stdout}`.trim();
        const link = said.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0];
        if (link) return reject(new TailscaleError("Tailscale needs your approval to give Tape an address.", link));
        const line = said.split("\n").find((l) => l.trim());
        reject(new TailscaleError(line?.trim() || (err.killed ? "Tailscale did not answer." : err.message)));
      });
    });

  return {
    async status() {
      if (!cli()) return { state: "missing", peers: [] };
      try {
        return parseStatus(JSON.parse(await run(["status", "--json"])));
      } catch {
        return { state: "stopped", peers: [] }; // the app is installed and quit, or signed out
      }
    },
    async target(port) {
      return parseTarget(JSON.parse((await run(["serve", "status", "--json"])) || "null"), port);
    },
    async serve(port, scheme, target) {
      await run(["serve", "--bg", "--yes", `--${scheme}=${port}`, target]);
    },
    async unserve(port, scheme) {
      await run(["serve", `--${scheme}=${port}`, "off"]);
    },
  };
}

/** For an isolated run (TAPE_HOME): it must not change what the user's own Tailscale serves. */
export const noTailscale: Tailscale = {
  status: async () => ({ state: "missing", peers: [] }),
  target: async () => null,
  serve: async () => {
    throw new TailscaleError("Tailscale is not installed on this Mac.");
  },
  unserve: async () => {},
};
