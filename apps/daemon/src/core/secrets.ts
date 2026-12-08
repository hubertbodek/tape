// Finds secrets in text read from the screen (OCR), with deterministic rules only: no model, no network. Used to mask
// them in frames sent to agents (redact.ts) and to scrub them from the OCR text the MCP server prints. Best effort:
// it catches the common shapes (provider key prefixes, JWTs, private keys, .env values, card numbers, random-looking
// tokens) and leaves alone what agents need to read (git SHAs, UUIDs, hashes, identifiers).
// No Node imports: the viewer bundles this file for its labels.
import type { OcrBlock, OcrBox, RedactionKind } from "./types.ts";

export type SecretKind = Exclude<RedactionKind, "manual">;

export const REDACTION_LABELS: Record<RedactionKind, string> = {
  "api-key": "API key",
  jwt: "JWT",
  "private-key": "Private key",
  "env-secret": "Secret value",
  password: "Password",
  card: "Card number",
  token: "Token",
  manual: "Drawn box",
};

/** A secret in one line of text: [start, end) character offsets. */
export interface SecretSpan {
  line: number;
  start: number;
  end: number;
  kind: SecretKind;
}

// Provider prefixes. Each needs enough characters after the prefix that ordinary words ("sk-learn") stay.
const PREFIXED: RegExp[] = [
  /sk-(?:proj-|ant-[a-z]+\d*-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic
  /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g, // Stripe secret and restricted keys
  /whsec_[A-Za-z0-9+/=]{20,}/g, // Stripe webhook secret
  /gh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /github_pat_[A-Za-z0-9_]{30,}/g,
  /glpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /xox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /xapp-\d-[A-Za-z0-9-]{10,}/g,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/g, // AWS access key id
  /AIza[0-9A-Za-z_-]{35}/g, // Google API key
  /npm_[A-Za-z0-9]{36}/g,
  /hf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /dop_v1_[a-f0-9]{64}/g, // DigitalOcean
];
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g;
/** user:password@ in a URL: the password. */
const URL_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]+)@/gi;
/**
 * KEY=value in a .env file, a shell or an INI file (aws_secret_access_key = …), or KEY: value in YAML: the value, when
 * the key names a secret. camelCase keys are code, where the value is an expression; quoted literals there are
 * QUOTED_PAIR's.
 */
const ENV_KEY = String.raw`(?:^|[\s;$#>-])(?:export\s+|set\s+)?([A-Z][A-Z0-9_]*|[a-z][a-z0-9]*(?:_[a-z0-9]+)*)`;
/**
 * KEY=value (a quoted value, or up to the next KEY=, comment or line end: "A=1 B=2" holds two), then KEY: value
 * (the rest of the line before a comment), so "run: DB_PASSWORD=…" is read as the assignment it holds.
 */
const ENV_LINES = [
  new RegExp(`${ENV_KEY}\\s*(=)\\s*("[^"]*"|'[^']*'|.*?(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|\\s+#|\\s*$))`, "d"),
  new RegExp(`${ENV_KEY}\\s*(:)\\s+(.*?)(?:\\s+#.*)?\\s*$`, "d"),
];
/** How many keys in one line the env rules read: PGHOST=db PGPASSWORD=… */
const ENV_KEYS_PER_LINE = 8;
/** An Authorization header's credentials, in a curl command or a request dump. */
const BEARER = /\b(?:Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{16,})/g;
// Whole words inside the key: PASSWORD and DBPASSWORD, not LOG_PASSTHROUGH or SECRETARY.
const ENV_SECRET_KEY =
  /PASS(?:WORD|WD|PHRASE)?(?![A-Z])|PWD|(?:^|_)PIN$|SECRET(?![A-Z])|TOKEN(?![A-Z])|(?:^|_)KEY$|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|(?:^|_)AUTH(?:_|$)/;
/** A key whose value may be all digits: a numeric password, where TOKEN_TTL=3600 or API_KEY_ID=42 is not one. */
const NUMERIC_PASSWORD_KEY = /PASS(?:WORD|WD|PHRASE)?(?![A-Z])|PWD|(?:^|_)PIN$/;
/** "key": "value" in JSON, YAML, TOML or code: the quoted value, when the key names a secret. */
const QUOTED_PAIR = /(["']?)([A-Za-z][\w.-]*)\1\s*[:=]\s*(["'])([^"'\s]{6,})\3/g;
const QUOTED_SECRET_KEY =
  /pass(?:word|wd|phrase)?(?![a-z])|(?:^|_)pin$|secret(?![a-z])|token(?![a-z])|(?:api|access|private)[_-]?keys?(?![a-z])|credential/i;
const PEM_BEGIN = /BEGIN [A-Z0-9 ]*PRIVATE KEY/;
const PEM_END = /END [A-Z0-9 ]*PRIVATE KEY/;
const PEM_BODY = /^[A-Za-z0-9+/=]{16,}$/;
/** How many lines after BEGIN a private key may take before the rule gives up looking for END. */
const PEM_MAX_LINES = 80;
const CARD = /(?<![\d.])\d(?:[ -]?\d){12,18}(?![\d.])/g;
const TOKEN = /[A-Za-z0-9+/_=-]{24,}/g;
/** Stripe object ids (cus_…, pi_…) are references an agent needs, not secrets. */
const OBJECT_ID = /^(?:acct|ch|cus|evt|in|pi|pm|price|prod|req|seti|sub|txn|cs|po|re|src|tok)_[A-Za-z0-9_]+$/;

/**
 * True for a value that is no secret: a placeholder, a number, a path, or code. A quoted value is a literal, so
 * brackets and dots in it are the secret's own characters; `numeric` allows a password of six or more digits.
 */
function placeholder(value: string, opts: { numeric?: boolean } = {}): boolean {
  const quoted = /^(["']).+\1$/.test(value.trim());
  const v = value.replace(/^["']|["']$/g, "").trim();
  return (
    v.length < 4 ||
    (/^\d+$/.test(v) && !(opts.numeric && v.length >= 6)) ||
    /^(?:true|false|null|none|undefined|changeme|example|placeholder|secret|password)$/i.test(v) ||
    /^(?:<.*>|\$\w+|\$\{.*\}|your[_-].*|x{3,}|\*{3,}|•{3,}|\.{3,})$/i.test(v) ||
    /^(?:[a-z][a-z0-9+.-]*:\/\/|\/|\.\/|~\/)/i.test(v) ||
    /process\.env|os\.environ|getenv/.test(v) ||
    // An expression in code: getToken(), config.apiKey, self.token
    (!quoted && (/[()]/.test(v) || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+;?$/.test(v)))
  );
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Visa, Mastercard, Amex, Discover, JCB, Diners: the prefixes that make a Luhn-valid number a card. */
const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[47]|6(?:011|5|4[4-9])|35|3[068])/;

function shannon(text: string): number {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / text.length) * Math.log2(n / text.length);
  return h;
}

const isWord = (w: string) => w.length >= 3 && /[aeiouyAEIOUY]/.test(w);
/** A path segment made of words: "src", "tape-verify", "Developer". */
const PATH_SEGMENT = /^[A-Za-z]?[a-z0-9]*[a-z][a-z0-9]*(?:[-_.][A-Za-z0-9]+)*$/;

/**
 * True for a random-looking token: mixed case and digits, high entropy, and not made of words. Identifiers are mostly
 * runs of three or more letters with a vowel (useDaemonStream, MAX_KEYFRAMES); random base62 and base64 rarely are.
 * Hex (git SHAs, hashes) and UUIDs have one case only, so they never count. Tuned on this repo, TypeScript's and
 * React's sources (13 of 20,944 long tokens flagged, mostly base64 digests) and on random keys (2 to 5% missed).
 */
export function randomLooking(token: string): boolean {
  const t = token.replace(/=+$/, "").replace(/^\/+|\/+$/g, "");
  if (t.length < 24) return false;
  if (/^[0-9a-fA-F-]+$/.test(t)) return false;
  if (!/[a-z]/.test(t) || !/[A-Z]/.test(t) || !/\d/.test(t)) return false;
  if (/^sha(?:1|256|384|512)-/i.test(t) || OBJECT_ID.test(t)) return false;
  // A path or URL: "//", or a segment made of words.
  const pathLike = (seg: string) =>
    seg.length > 0 &&
    seg.length < t.length &&
    PATH_SEGMENT.test(seg) &&
    seg.split(/[-_.]/).some((p) => /^[A-Za-z]?[a-z]{2,}$/.test(p) && isWord(p));
  if (t.includes("//") || t.split("/").some(pathLike)) return false;
  if (shannon(t) < 3.8) return false;
  const letters = t.replace(/[^A-Za-z]/g, "").length;
  const words = t.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? [];
  const wordy = words.filter(isWord).reduce((n, w) => n + w.length, 0);
  return wordy / Math.max(1, letters) < 0.6;
}

/** Ranges already claimed in a line, so a later, weaker rule does not report the same characters again. */
function free(spans: SecretSpan[], line: number, start: number, end: number): boolean {
  return !spans.some((s) => s.line === line && s.start < end && start < s.end);
}

/**
 * Every secret in `lines` (one OCR block or line of text each, in reading order). A private key spans lines: BEGIN,
 * then each base64 line until END, skipping text beside it (a sidebar read into the same rows).
 */
export function findSecrets(lines: readonly string[]): SecretSpan[] {
  const spans: SecretSpan[] = [];
  const add = (line: number, start: number, end: number, kind: SecretKind) => {
    if (end > start && free(spans, line, start, end)) spans.push({ line, start, end, kind });
  };
  let pemFrom = -1;
  lines.forEach((text, line) => {
    if (pemFrom >= 0) {
      if (PEM_END.test(text)) {
        add(line, 0, text.length, "private-key");
        pemFrom = -1;
        return;
      }
      if (line - pemFrom > PEM_MAX_LINES) pemFrom = -1;
      if (PEM_BODY.test(text.trim())) {
        add(line, 0, text.length, "private-key");
        return;
      }
      // Text read in between (another window's line) goes through the other rules.
    }
    if (PEM_BEGIN.test(text)) {
      add(line, 0, text.length, "private-key");
      if (!PEM_END.test(text)) pemFrom = line;
      return;
    }
    for (const re of PREFIXED) for (const m of text.matchAll(re)) add(line, m.index, m.index + m[0].length, "api-key");
    for (const m of text.matchAll(JWT)) add(line, m.index, m.index + m[0].length, "jwt");
    for (const m of text.matchAll(BEARER)) {
      const at = m.index + m[0].length - m[1]!.length;
      add(line, at, at + m[1]!.length, "token");
    }
    for (const m of text.matchAll(URL_PASSWORD)) {
      const at = m.index + m[0].length - 1 - m[1]!.length;
      if (!placeholder(m[1]!)) add(line, at, at + m[1]!.length, "password");
    }
    for (const rule of ENV_LINES) {
      // Every key on the line: the first may name nothing secret (PGHOST=db PGPASSWORD=…), or there may be two.
      for (let from = 0, n = 0; n < ENV_KEYS_PER_LINE; n++) {
        const env = rule.exec(text.slice(from));
        if (!env) break;
        const key = env[1]!.toUpperCase();
        // An unquoted value may run into a command (APP_PASSWORD=pw42 node -e '…'): its first word is tried too.
        const value = [env[3]!, env[2] === "=" ? env[3]!.split(/\s/)[0]! : ""].find((v) => {
          // A lowercase key set to a bare name without digits is code (token = data), not a value.
          const code = /[a-z]/.test(env[1]!) && /^[A-Za-z_$][\w$]*;?$/.test(v) && !/\d/.test(v);
          // After a colon, prose is as likely as YAML ("TOKEN: Expired!"): one word with a digit only.
          const prose = env[2] === ":" && (/\s/.test(v) || !/\d/.test(v));
          return v && !code && !prose && ENV_SECRET_KEY.test(key) && !placeholder(v, { numeric: NUMERIC_PASSWORD_KEY.test(key) });
        });
        if (value) {
          const at = from + env.indices![3]![0];
          add(line, at, at + value.length, "env-secret");
          // The same value anywhere else on the line ("# was …"), quoted or not, is the same secret.
          const bare = value.replace(/^(["'])(.*)\1$/, "$2");
          for (let i = text.indexOf(bare); i >= 0; i = text.indexOf(bare, i + bare.length)) add(line, i, i + bare.length, "env-secret");
        }
        from += env.indices![1]![1];
      }
    }
    for (const m of text.matchAll(QUOTED_PAIR)) {
      // camelCase keys as words: secretKey and dbPassword name secrets, secretary and tokenizer do not.
      const key = m[2]!.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
      if (!QUOTED_SECRET_KEY.test(key) || placeholder(m[4]!, { numeric: NUMERIC_PASSWORD_KEY.test(key.toUpperCase()) })) continue;
      const at = m.index + m[0].length - 1 - m[4]!.length;
      add(line, at, at + m[4]!.length, "env-secret");
    }
    for (const m of text.matchAll(CARD)) {
      const digits = m[0].replace(/\D/g, "");
      if (digits.length >= 13 && digits.length <= 19 && CARD_PREFIX.test(digits) && luhn(digits)) {
        add(line, m.index, m.index + m[0].length, "card");
      }
    }
    for (const m of text.matchAll(TOKEN)) {
      if (randomLooking(m[0])) add(line, m.index, m.index + m[0].length, "token");
    }
  });
  return spans.sort((a, b) => a.line - b.line || a.start - b.start);
}

/** `text` with every secret replaced by "[redacted: <kind>]". Lines are split on "\n", as ocr.json joins its blocks. */
export function scrubText(text: string): string {
  const lines = text.split("\n");
  const spans = findSecrets(lines);
  if (!spans.length) return text;
  for (const s of [...spans].reverse()) {
    const l = lines[s.line]!;
    lines[s.line] = `${l.slice(0, s.start)}[redacted: ${REDACTION_LABELS[s.kind]}]${l.slice(s.end)}`;
  }
  return lines.join("\n");
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * The box that masks a secret in `block`: the whole line, a little taller. Vision gives one box per line, and where a
 * secret sits inside it can only be estimated from character counts, which drift by a word or more in proportional
 * fonts. The text agents read keeps the rest of the line, with the secret replaced.
 */
export function lineBox(block: OcrBlock): OcrBox {
  const { box } = block;
  const left = clamp01(box.x - 0.004);
  const right = clamp01(box.x + box.w + 0.004);
  const top = clamp01(box.y - box.h * 0.2);
  const bottom = clamp01(box.y + box.h * 1.2);
  const round = (v: number) => Math.round(v * 10000) / 10000;
  return { x: round(left), y: round(top), w: round(right - left), h: round(bottom - top) };
}

/** The boxes to mask in one frame's OCR blocks, one per secret. */
export function detectSecrets(blocks: readonly OcrBlock[]): Array<{ kind: SecretKind; box: OcrBox }> {
  return findSecrets(blocks.map((b) => b.text)).map((s) => ({ kind: s.kind, box: lineBox(blocks[s.line]!) }));
}
