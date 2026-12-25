// Copy Diagnostics (#23): what a bug report needs from the daemon, as one plain-text block a tester pastes into
// an issue. The app adds its own part (version, macOS, permissions) in apps/macos/Sources/Tape/Diagnostics.swift,
// which also redacts the log the same way when the daemon is down. Both pass test/fixtures/redaction.json.
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CaptureSource, SetupReport } from "./types.ts";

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
  // Spelled out so JavaScript and ICU (Swift) agree: word edges are (?<![A-Za-z0-9_]) rather than \b, whitespace is
  // [ \t\r\n] (plus NBSP and NEL around secret keys) rather than \s, and a line ends at (?![^\r\n]) rather than $.
  // (Under case-insensitive matching ICU still folds a few exotic letters, like the Kelvin sign; JavaScript does not.)
  // Every match starts at the edge of a run (a lookbehind), so a long line costs linear time.
  // The user's own home first, so its paths read ~/…; then anyone's /Users/<name> (any case: APFS ignores it), plain or URL-encoded.
  const own = home.replace(/\/+$/, "");
  if (own)
    out = out.replace(new RegExp(own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=[/ \\t\\r\\n\"'`<>:;,)]|(?![^\\r\\n]))", "g"), "~");
  out = out.replace(/\/Users\/(?!Shared(?![A-Za-z0-9_]))[^/ \t\r\n"'`<>:;,)]+/gi, "/Users/<user>");
  out = out.replace(/%2FUsers%2F[^ \t\r\n"'`<>&?#]+/gi, "%2FUsers%2F<path>");
  // Header lines whose whole value is a secret, also as JSON keys
  out = out.replace(
    /(?<![A-Za-z0-9_-])(cookie|set-cookie|authorization|proxy-authorization)(["']?[ \t\u00a0\u0085]*[:=][ \t\u00a0\u0085]*)[^\r\n]*/gi,
    `$1$2${R}`,
  );
  // https://user:pass@host
  out = out.replace(/(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/ \t\r\n:@]+:[^/ \t\r\n@]+@/gi, `$1${R}@`);
  // Query and fragment values: ?code=…&state=…
  out = out.replace(/([?&#][A-Za-z0-9_.%[\]-]+=)[^& \t\r\n"'`<>#]+/g, `$1${R}`);
  // Authorization schemes
  out = out.replace(/(?<![A-Za-z0-9_])(Bearer|Basic|Token)[ \t\u00a0\u0085]+[A-Za-z0-9._~+/=-]+/gi, `$1 ${R}`);
  // key=value, key: value, "key": "value" for keys that name a secret (found by a lookahead, so the key is read once). A
  // quoted value goes whole (spaces and escaped quotes included), or to the end of the line when its closing quote is
  // missing; the value may start on the next line.
  out = out.replace(
    /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*?(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session))([A-Za-z0-9_-]+)(["']?[ \t\u00a0\u0085]*[:=](?:[ \t\u00a0\u0085]*\r?\n)?[ \t\u00a0\u0085]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|["'][^\r\n]*|[^ \t \u0085\r\n"',;&}<]+)/gi,
    `$1$2${R}`,
  );
  // Well-known token shapes: OpenAI/Anthropic, GitHub, Slack, Hugging Face, npm, AWS, Google, JWTs
  out = out.replace(
    /(?<![A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|(?<!-)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
    R,
  );
  // Long random-looking strings: 32+ hex digits, or 32+ characters mixing upper case, lower case and digits
  out = out.replace(/(?<![A-Za-z0-9_])[A-Fa-f0-9]{32,}(?![A-Za-z0-9_])/g, R);
  out = out.replace(/[A-Za-z0-9+_=-]{32,}/g, (m) => (/[A-Z]/.test(m) && /[a-z]/.test(m) && /[0-9]/.test(m) ? R : m));
  out = out.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
  // Last, what lies under a home: it names the user's own files; only Tape's own folders stay. A quoted path goes whole,
  // to its closing quote ("…" skips escaped quotes, and an escaped quote does not open one; in '…' an apostrophe inside a
  // word, or one followed by more of the path, stays). Unquoted, folder names may hold spaces, brackets, commas and
  // apostrophes, so the path goes on through them while a "/" follows within the next words (before another path
  // starts); it stops at a quote, colon or the end of the line, and the error text after it stays. Placeholders inside
  // it go with it.
  out = out.replace(
    /(?<!\\)"(~|\/Users\/<user>)\/(?!(?:Library\/(?:Application Support|Logs|Caches)\/Tape|Applications\/Tape\.app)[\/"])(?:[^"\\\r\n]|\\.)*"/g,
    '"$1/<path>"',
  );
  out = out.replace(
    /'(~|\/Users\/<user>)\/(?!(?:Library\/(?:Application Support|Logs|Caches)\/Tape|Applications\/Tape\.app)[\/'])(?:[^'\r\n]|(?<=[^ \t\r\n"'`<>:;,()\/])'(?=[^ \t\r\n"'`<>:;,()\/]|[ \t](?:[^ \t\r\n"'`<>:;\/]|[ \t](?![\/~])){0,255}\/))*'/g,
    "'$1/<path>'",
  );
  out = out.replace(
    /(~|\/Users\/<user>)\/(?!(?:Library\/(?:Application Support|Logs|Caches)\/Tape|Applications\/Tape\.app)(?=[\/\r\n"'`<>:;]|(?![^\r\n])|[ \t.),](?!(?:[^ \t\r\n"'`<>:;\/]|[ \t](?![\/~])){0,255}\/)))(?:[^ \t\r\n"'`<>:;,)]|(?<=[^ \t\r\n"'`<>:;,()\/])'(?=[^ \t\r\n"'`<>:;,()\/]|[ \t](?:[^ \t\r\n"'`<>:;\/]|[ \t](?![\/~])){0,255}\/)|<(?:redacted|email|user)>|[ \t](?![\/~])(?=(?:[^ \t\r\n"'`<>:;\/]|[ \t](?![\/~])){0,255}\/)|\)(?=(?:[^ \t\r\n"'`<>:;\/]|[ \t](?![\/~])){0,255}\/)|,(?![\/~])(?=(?:[^ \t\r\n"'`<>:;\/]|[ \t](?![\/~])){0,255}\/))+/g,
    "$1/<path>",
  );
  return out;
}

/**
 * The last `lines` lines of `file`, read from its end (at most `maxBytes`); null when it cannot be read. Lines stay whole,
 * so redaction sees every token in full.
 */
export async function readTail(file: string, lines = 120, maxBytes = 48 * 1024): Promise<string | null> {
  let fh;
  try {
    fh = await open(file, "r");
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let all = buf.toString("utf8").split("\n");
    if (start > 0) all = all.slice(1); // the first line was cut by the byte window
    if (all.at(-1) === "") all.pop();
    return all.slice(-lines).join("\n");
  } catch {
    return null; // missing, a folder, unreadable
  } finally {
    await fh?.close();
  }
}

export interface DiagnosticsInput {
  health: unknown;
  setup: SetupReport;
  release: boolean;
  node: string;
  logPath: string;
  log: string | null;
  /** daemon/machines.ts: how many other machines can read, without names or address. */
  machines?: string;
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
    ...(checkout
      ? [`Checkout: ${[checkout.branch, checkout.commit].filter(Boolean).join(" @ ") || "?"} (${JSON.stringify(checkout.path)})`]
      : []),
    // Paths as JSON strings, so redaction hides a folder name with spaces or quotes whole.
    `Data: ${JSON.stringify(setup.daemon.home)}`,
    `Extension folder: ${setup.extension.folder ? JSON.stringify(setup.extension.folder) : "none"}`,
    `Browsers connected: ${setup.extension.connected.map(browser).join("; ") || "none"}`,
    `Models: ${setup.models.map((m) => `${m.id} ${m.status}${m.status === "present" ? ` (${JSON.stringify(m.path)})` : ""}${m.error ? `: ${m.error}` : ""}`).join(", ")}`,
    `Tools: ${setup.tools.map((t) => `${t.name} ${t.path ? JSON.stringify(t.path) : "not found"}`).join(", ")}`,
    ...(d.machines ? [d.machines] : []),
    "",
    "GET /api/health",
    JSON.stringify(d.health, null, 2),
    "",
    d.log === null ? `No readable log at ${d.logPath}` : `Last lines of ${d.logPath}`,
    ...(d.log === null ? [] : [d.log || "(empty)"]),
  ];
  return redact(lines.join("\n"), home);
}
