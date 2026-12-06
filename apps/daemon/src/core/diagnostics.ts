// Copy Diagnostics (#23): what a bug report needs from the daemon, as one plain-text block a tester pastes into
// an issue. The app adds its own part (version, macOS, permissions) in apps/macos/Sources/Tape/Diagnostics.swift,
// which also redacts the log the same way when the daemon is down. Both pass test/fixtures/redaction.json.
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentStatus, CaptureSource, SetupReport } from "./types.ts";

/** Where Tape.app sends the daemon's output (Daemon.swift); under HOME, so a test's fake HOME has its own. */
export function logFile(home: string = homedir()): string {
  return join(home, "Library", "Logs", "Tape", "daemon.log");
}

const R = "<redacted>";

/**
 * Takes tokens, passwords, query values, e-mail addresses and the user's name (in home paths) out of `text`.
 * Every rule here has a twin in Diagnostics.swift; change both, and the shared fixture.
 */
export function redact(text: string, home: string = homedir()): string {
  let out = text;
  // The user's own home first, so its paths read ~/…; then anyone's /Users/<name>, plain or URL-encoded.
  const own = home.replace(/\/+$/, "");
  if (own) out = out.replace(new RegExp(own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=[/\\s\"'`<>:;,)]|$)", "gm"), "~");
  out = out.replace(/\/Users\/(?!Shared\b)[^/\s"'`<>:;,)]+/g, "/Users/<user>");
  out = out.replace(/%2FUsers%2F[^%\s"'`<>&]+/gi, "%2FUsers%2F<user>");
  // Header lines whose whole value is a secret
  out = out.replace(/\b(cookie|set-cookie|authorization|proxy-authorization)(\s*[:=]\s*)[^\n]*/gi, `$1$2${R}`);
  // https://user:pass@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${R}@`);
  // Query and fragment values: ?code=…&state=…
  out = out.replace(/([?&#][A-Za-z0-9_.%[\]-]+=)[^&\s"'`<>#]+/g, `$1${R}`);
  // Authorization schemes
  out = out.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${R}`);
  // key=value, key: value, "key": "value" for keys that name a secret
  out = out.replace(
    /\b([A-Za-z0-9_-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)[^\s"',;&}<]+/gi,
    `$1$2${R}`,
  );
  // Well-known token shapes: OpenAI/Anthropic, GitHub, Slack, AWS, Google, JWTs
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
    R,
  );
  // Long random-looking strings: 32+ hex digits, or 32+ characters mixing upper case, lower case and digits
  out = out.replace(/\b[A-Fa-f0-9]{32,}\b/g, R);
  out = out.replace(/[A-Za-z0-9+_=-]{32,}/g, (m) => (/[A-Z]/.test(m) && /[a-z]/.test(m) && /[0-9]/.test(m) ? R : m));
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
  return out;
}

/** The last `lines` lines of `file`, read from its end (at most `maxBytes`); null when there is no such file. */
export async function readTail(file: string, lines = 120, maxBytes = 48 * 1024): Promise<string | null> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch {
    return null;
  }
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let all = buf.toString("utf8").split("\n");
    if (start > 0) all = all.slice(1); // the first line was cut by the byte window
    if (all.at(-1) === "") all.pop();
    return all
      .slice(-lines)
      .map((l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l))
      .join("\n");
  } finally {
    await fh.close();
  }
}

export interface DiagnosticsInput {
  health: unknown;
  setup: SetupReport;
  /** null when the agents did not answer in time. */
  agents: AgentStatus[] | null;
  release: boolean;
  node: string;
  logPath: string;
  log: string | null;
}

function browser(s: CaptureSource): string {
  const ext = [s.version && `Tape extension ${s.version}`, s.build && `build ${s.build}`].filter(Boolean).join(", ");
  return `${s.name} (${ext || "extension version unknown"})`;
}

/** The daemon's part of the block. `home` is the one redaction uses. */
export function diagnosticsText(d: DiagnosticsInput, home: string = homedir()): string {
  const { setup } = d;
  const checkout = setup.daemon.checkout;
  const lines = [
    `Daemon: ${setup.daemon.url}, Node ${d.node}, ${d.release ? "release bundle" : "checkout"}`,
    ...(checkout ? [`Checkout: ${[checkout.branch, checkout.commit].filter(Boolean).join(" @ ") || "?"} (${checkout.path})`] : []),
    `Data: ${setup.daemon.home}`,
    `Extension folder: ${setup.extension.folder ?? "none"}`,
    `Browsers connected: ${setup.extension.connected.map(browser).join("; ") || "none"}`,
    `Models: ${setup.models.map((m) => `${m.id} ${m.status}${m.status === "present" ? ` (${m.path})` : ""}${m.error ? `: ${m.error}` : ""}`).join(", ")}`,
    `Tools: ${setup.tools.map((t) => `${t.name} ${t.path ?? "not found"}`).join(", ")}`,
    `Agents: ${d.agents ? d.agents.map((a) => `${a.name} ${a.installed ? a.connection : "not installed"}`).join(", ") : "did not answer in time"}`,
    "",
    "GET /api/health",
    JSON.stringify(d.health, null, 2),
    "",
    d.log === null ? `No log at ${d.logPath}` : `Last lines of ${d.logPath}`,
    ...(d.log === null ? [] : [d.log || "(empty)"]),
  ];
  return redact(lines.join("\n"), home);
}
