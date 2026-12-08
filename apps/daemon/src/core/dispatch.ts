// Quick dispatch (#90): after a recording stops, the app's post-stop panel can hand its tape:// ref to a local agent
// the person set up in Settings. A target is a command template the person typed; Tape splits it into arguments once,
// like a shell would, and then fills placeholders inside each argument. It never runs a shell, so nothing a recording
// carries (its title, its slug, the note) can add a command, a pipe or an argument of its own.
//
// No Node imports: the viewer imports the presets and the parser to check a command before it saves.
import type { DispatchSettings, DispatchTarget, PostStopHud } from "./types.ts";

/** Keys 1 to 9 pick a target in the panel. */
export const MAX_TARGETS = 9;
export const MAX_NOTE = 2000;
const MAX_COMMAND = 2000;
const MAX_NAME = 60;
const MAX_CWD = 1024;

export const DEFAULT_POST_STOP_HUD: PostStopHud = { enabled: false, focusOnStop: false };

/**
 * What a command can use. Each one is data Tape made or the person typed, never text from the page or the
 * recording's title, so none of them can start with "-" and become an option of the command.
 */
export const PLACEHOLDERS = {
  ref: "The recording's ref, tape://12/slug",
  note: "What you typed in the panel; an argument that is only {{note}} is left out when it is empty",
  url: "The recording in the viewer, http://localhost:47823/r/<id>",
  id: "The recording's id",
  number: "The recording's number",
} as const;
export type Placeholder = keyof typeof PLACEHOLDERS;

/** What the panel fills in, per dispatch. */
export type DispatchValues = Record<Placeholder, string>;

export interface DispatchPreset {
  name: string;
  command: string;
  hint: string;
}

/** Starting points for Settings → Add target. */
export const DISPATCH_PRESETS: readonly DispatchPreset[] = [
  {
    name: "Claude Code",
    command: 'claude -p "Inspect and fix the bug in {{ref}}. {{note}}"',
    hint: "Runs Claude Code headless in the working directory; its output goes to the dispatch log.",
  },
  {
    name: "Codex",
    command: 'codex exec "Inspect and fix the bug in {{ref}}. {{note}}"',
    hint: "Runs Codex headless in the working directory; its output goes to the dispatch log.",
  },
  {
    name: "T3 Code",
    command: 'open "t3code://new?prompt=Inspect%20and%20fix%20the%20bug%20in%20{{ref|uri}}.%20{{note|uri}}"',
    hint: 'Opens a new T3 Code thread with the prompt. Add &repo=owner/name to the link to pick the project, and -a "T3 Code (Nightly)" after open to pick the app.',
  },
  {
    name: "Script",
    command: "~/bin/tape-dispatch {{ref}} {{note}}",
    hint: "Your own script. It also gets TAPE_REF, TAPE_NOTE, TAPE_URL, TAPE_ID and TAPE_NUMBER in its environment.",
  },
];

export class DispatchConfigError extends Error {
  readonly status = 400;
}

const fail = (message: string): never => {
  throw new DispatchConfigError(message);
};

/** Characters a shell would treat as syntax. Tape runs no shell, so outside quotes they are refused, not passed on. */
const SHELL_SYNTAX = new Set(["|", "&", ";", "<", ">", "`", "$", "(", ")"]);

/**
 * Splits a command template into arguments the way a shell splits words: spaces separate, '…' keeps everything,
 * "…" keeps everything but \" and \\, and a backslash outside quotes takes the next character as it is. Nothing
 * else a shell does happens: no variables, no globs, no ~ (the first argument and the working directory expand it).
 */
export function splitCommand(template: string): string[] {
  const args: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < template.length; i++) {
    const c = template[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else current += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && (template[i + 1] === '"' || template[i + 1] === "\\")) current += template[++i];
      else current += c;
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (inWord) args.push(current);
      current = "";
      inWord = false;
      continue;
    }
    inWord = true;
    const close = c === "{" && template[i + 1] === "{" ? template.indexOf("}}", i + 2) : -1;
    if (close !== -1) {
      // A placeholder like {{note|uri}} is one piece, | and all.
      current += template.slice(i, close + 2);
      i = close + 1;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\\") {
      if (i + 1 >= template.length) fail("The command ends with a backslash");
      current += template[++i];
    } else if (SHELL_SYNTAX.has(c))
      fail(`Tape runs the command without a shell, so ${c} would not work. Quote it, or put the steps in a script and run that.`);
    else current += c;
  }
  if (quote) fail(`The command has an unclosed ${quote}`);
  if (inWord) args.push(current);
  return args;
}

const PLACEHOLDER = /\{\{\s*([a-z]+)(\|uri)?\s*\}\}/g;
const HAS_PLACEHOLDER = /\{\{\s*[a-z]+(\|uri)?\s*\}\}/;

/** Every {{…}} in `text`, checked against PLACEHOLDERS. */
function placeholdersIn(text: string, where: string): Placeholder[] {
  const found: Placeholder[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    if (!(m[1]! in PLACEHOLDERS))
      fail(
        `${where} uses {{${m[1]}}}; Tape knows ${Object.keys(PLACEHOLDERS)
          .map((p) => `{{${p}}}`)
          .join(", ")}`,
      );
    found.push(m[1] as Placeholder);
  }
  if (/\{\{|\}\}/.test(text.replace(PLACEHOLDER, ""))) fail(`${where} has a {{ or }} that is not a placeholder`);
  return found;
}

/** Fills the placeholders of one argument; `{{x|uri}}` is URI-encoded, for deep links. */
function fill(arg: string, values: DispatchValues): string {
  return arg.replace(PLACEHOLDER, (_, name: Placeholder, uri?: string) => {
    const value = values[name] ?? "";
    return uri ? encodeURIComponent(value) : value;
  });
}

/**
 * The argv for one dispatch: the template split first, then each argument filled. An argument that is only a
 * placeholder and comes out empty (a blank note) is dropped instead of passed as "".
 */
export function buildArgs(template: string, values: DispatchValues): string[] {
  const words = splitCommand(template);
  const out: string[] = [];
  for (const word of words) {
    let filled = fill(word, values);
    const templated = HAS_PLACEHOLDER.test(word);
    if (templated && filled === "" && word.replace(PLACEHOLDER, "").trim() === "") continue;
    // "fix {{ref}}. {{note}}" with a blank note ends in "fix tape://12. ", not with a stray space.
    if (templated && !/\s$/.test(word)) filled = filled.trimEnd();
    if (filled.includes("\0")) fail("An argument holds a NUL character");
    out.push(filled);
  }
  return out;
}

/** Checks one target from Settings and returns it as settings.json keeps it. Throws DispatchConfigError (400). */
export function validateTarget(raw: unknown, index: number, takenIds: Set<string>): DispatchTarget {
  const where = `Target ${index + 1}`;
  if (!raw || typeof raw !== "object") return fail(`${where} is not an object`);
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (!name) fail(`${where} needs a name`);
  if (name.length > MAX_NAME) fail(`${where}: the name is longer than ${MAX_NAME} characters`);
  const command = typeof r.command === "string" ? r.command.trim() : "";
  if (!command) fail(`${name} needs a command`);
  if (command.length > MAX_COMMAND) fail(`${name}: the command is longer than ${MAX_COMMAND} characters`);
  const words = splitCommand(command);
  if (words.length === 0) fail(`${name} needs a command`);
  // The program itself is never a placeholder: a ref or a note picks arguments, not what runs.
  if (placeholdersIn(words[0]!, `${name}'s program`).length) fail(`${name}: the program to run cannot be a placeholder`);
  for (const w of words.slice(1)) placeholdersIn(w, name);
  let cwd: string | undefined;
  if (r.cwd !== undefined && r.cwd !== null && r.cwd !== "") {
    if (typeof r.cwd !== "string") fail(`${name}: the working directory must be text`);
    cwd = (r.cwd as string).trim();
    if (cwd.length > MAX_CWD) fail(`${name}: the working directory is too long`);
    if (cwd && !cwd.startsWith("/") && cwd !== "~" && !cwd.startsWith("~/"))
      fail(`${name}: the working directory must be a full path (/… or ~/…)`);
    if (/\{\{|\}\}/.test(cwd)) fail(`${name}: the working directory cannot use placeholders`);
    if (!cwd) cwd = undefined;
  }
  let id = typeof r.id === "string" && /^[a-z0-9-]{1,32}$/.test(r.id) && !takenIds.has(r.id) ? r.id : "";
  if (!id) {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 24) || "target";
    id = base;
    for (let n = 2; takenIds.has(id); n++) id = `${base}-${n}`;
  }
  takenIds.add(id);
  return { id, name, command, ...(cwd && { cwd }) };
}

/** Checks the whole list Settings saves (it replaces the stored one). */
export function validateTargets(raw: unknown): DispatchTarget[] {
  if (!Array.isArray(raw)) return fail("dispatch.targets must be a list");
  if (raw.length > MAX_TARGETS) fail(`At most ${MAX_TARGETS} targets: keys 1 to ${MAX_TARGETS} pick them`);
  const ids = new Set<string>();
  return raw.map((t, i) => validateTarget(t, i, ids));
}

/** Reads settings.json's `dispatch`, dropping what no longer checks out instead of failing the whole file. */
export function readDispatch(raw: unknown): DispatchSettings | undefined {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { targets?: unknown }).targets)) return undefined;
  const ids = new Set<string>();
  const targets: DispatchTarget[] = [];
  for (const t of (raw as { targets: unknown[] }).targets.slice(0, MAX_TARGETS)) {
    try {
      targets.push(validateTarget(t, targets.length, ids));
    } catch {
      // A hand edit that no longer parses: leave it out, Settings shows the rest.
    }
  }
  return { targets };
}

/** Reads settings.json's `postStopHud`. */
export function readPostStopHud(raw: unknown): PostStopHud | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  return { enabled: r.enabled === true, focusOnStop: r.focusOnStop === true };
}

/** Applies PUT /api/settings's `postStopHud`, which may name one field. */
export function patchPostStopHud(current: PostStopHud | undefined, raw: unknown): PostStopHud {
  if (!raw || typeof raw !== "object") return fail("postStopHud must be an object");
  const r = raw as Record<string, unknown>;
  const next = { ...DEFAULT_POST_STOP_HUD, ...current };
  for (const key of ["enabled", "focusOnStop"] as const) {
    if (!(key in r)) continue;
    if (typeof r[key] !== "boolean") fail(`postStopHud.${key} must be true or false`);
    next[key] = r[key] as boolean;
  }
  return next;
}

/** The panel's note: one line or a few, without control characters other than newlines and tabs. */
export function cleanNote(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") return fail("note must be text");
  if (raw.length > MAX_NOTE) fail(`The note is longer than ${MAX_NOTE} characters`);
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
}
