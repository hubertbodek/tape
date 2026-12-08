// Runs a quick-dispatch target (#90; the template rules are in core/dispatch.ts). The command starts detached with
// its arguments as an array, never through a shell, and its output goes to a log under <TAPE_HOME>/dispatch. Tape
// answers once the command started, or with its error when it could not start or failed at once.
import { spawn } from "node:child_process";
import { existsSync, openSync, closeSync, writeSync, statSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { buildArgs, type DispatchValues } from "../core/dispatch.ts";
import type { DispatchResult, DispatchTarget } from "../core/types.ts";
import { cliSearchPath } from "./agents.ts";

export interface DispatchOptions {
  /** Where the logs go: <TAPE_HOME>/dispatch. */
  logDir: string;
  /** The home folder ~ expands to. */
  home?: string;
  /** How long a command that fails at once (not found, bad flag) has to say so before Tape answers. */
  graceMs?: number;
  /** Extra environment for tests. */
  env?: NodeJS.ProcessEnv;
}

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

const expandHome = (p: string, home: string) => (p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p);

/** The program's full path: as written when it has a slash, else found on PATH or where CLIs usually install. */
export function resolveProgram(program: string, home: string, path: string): string | null {
  if (program.includes("/")) {
    const full = expandHome(program, home);
    return existsSync(full) ? full : null;
  }
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, program);
    try {
      if (statSync(full).isFile()) return full;
    } catch {
      // not here
    }
  }
  return null;
}

const tail = (file: string, max = 600) => {
  try {
    const text = readFileSync(file, "utf8");
    const body = text.slice(text.indexOf("\n---\n") + 5).trim();
    return body.length > max ? `…${body.slice(-max)}` : body;
  } catch {
    return "";
  }
};

/** Starts `target` for one recording and resolves once it runs; rejects (with a status) when it cannot. */
export async function runDispatch(target: DispatchTarget, values: DispatchValues, opts: DispatchOptions): Promise<DispatchResult> {
  const home = opts.home ?? homedir();
  const args = buildArgs(target.command, values);
  const [program, ...rest] = args;
  if (!program) throw httpError(400, `${target.name} has no command`);
  const path = cliSearchPath(home, opts.env?.PATH ?? process.env.PATH);
  const bin = resolveProgram(program, home, path);
  if (!bin) throw httpError(422, `${target.name}: ${program} was not found. Use its full path in Settings → Quick dispatch.`);
  const cwd = target.cwd ? expandHome(target.cwd, home) : home;
  if (!existsSync(cwd)) throw httpError(422, `${target.name}: the working directory ${target.cwd} does not exist`);

  await mkdir(opts.logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const log = join(opts.logDir, `${stamp}-${values.id}-${target.id}.log`);
  const fd = openSync(log, "a", 0o600);
  writeSync(fd, `${target.name}: ${JSON.stringify([bin, ...rest])}\ncwd: ${cwd}\n---\n`);

  const child = spawn(bin, rest, {
    cwd,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: {
      ...process.env,
      ...opts.env,
      PATH: path,
      TAPE_REF: values.ref,
      TAPE_NOTE: values.note,
      TAPE_URL: values.url,
      TAPE_ID: values.id,
      TAPE_NUMBER: values.number,
    },
  });
  closeSync(fd);

  const outcome = await new Promise<{ error?: Error; code?: number | null; running?: boolean }>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ error });
    });
    child.once("spawn", () => {
      timer = setTimeout(() => resolve({ running: true }), opts.graceMs ?? 1500);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
  });
  child.unref();

  if (outcome.error) throw httpError(422, `${target.name} could not start: ${outcome.error.message}`);
  if (!outcome.running && outcome.code !== 0) {
    const out = tail(log);
    throw httpError(
      502,
      `${target.name} exited with ${outcome.code === null ? "a signal" : `code ${outcome.code}`}${out ? `: ${out}` : ""}`,
    );
  }
  return { ok: true, target: target.name, log, ...(!outcome.running && { exitCode: 0 }) };
}
