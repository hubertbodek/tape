// `npm run bugbash -w @tape/e2e [-- <slug>...]`: a bug bash on the viewer. One `e2e explore` per charter, four at a
// time, each on its own isolated daemon and library, through Claude Code on your own login (explore.config.ts).
// Findings are leads: triage and prove them as e2e/README.md → Bug bash says.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

interface Charter {
  readonly slug: string;
  /** A persona from explore.config.ts. */
  readonly agent: "default" | "skeptic" | "fuzzer";
  /** Omitted with `changedSince`: e2e then plans from the diff, and ends `skipped` when no user can see the change. */
  readonly goal?: string;
  /** Explore only what the branch changed since its merge base with this ref. */
  readonly changedSince?: string;
}

// One area and one stance each, naming where to start. Name only controls the viewer has: the explorer reports a
// promised control it cannot find as a defect. Add a charter for a feature the release touches.
const CHARTERS: readonly Charter[] = [
  { slug: "changed", agent: "default", changedSince: "origin/main" },
  {
    slug: "library",
    agent: "skeptic",
    goal: "Starting at the library, check each recording card's title, date and duration against the recording's own page; report any time, length or label that disagrees",
  },
  {
    slug: "player",
    agent: "default",
    goal: "Open the recording 'Login redirect loop' and use the player: play, pause, seek from the timeline and from transcript lines, change speed, and try each shortcut the ? sheet lists; report a control that does nothing or leaves the video, timeline and transcript out of step",
  },
  {
    slug: "rename",
    agent: "fuzzer",
    goal: "Open the untitled recording and rename it to each of: an empty title, a 300-character title, 'Zażółć gęślą jaźń 🎬', '  leading and trailing spaces  ', and '<b>bold</b>'; after each, reload the page and go back to the library; report a title that is lost, altered or rendered wrong",
  },
  {
    slug: "requests",
    agent: "skeptic",
    goal: "Open the recording 'Checkout returns 500 on save' and go through its timeline, network and console tabs: search them, open the 500 response from /api/save, and jump to it in the video; check every count and status against the rows it summarizes",
  },
];

const OUT = ".e2e/bugbash";
const PARALLEL = 4;
const EXIT: Record<number, string> = {
  0: "no issue",
  1: "issues reported, or nothing explored",
  2: "config or agent error",
  3: "environment error",
  4: "runner error",
  130: "interrupted",
};
const label = (code: number | string) => (typeof code === "string" ? `stopped by ${code}` : (EXIT[code] ?? `exit ${code}`));

process.chdir(import.meta.dirname);
const require = createRequire(import.meta.url);

const wanted = process.argv.slice(2);
const unknown = wanted.filter((slug) => !CHARTERS.some((c) => c.slug === slug));
if (unknown.length > 0) {
  console.error(`No charter ${unknown.join(", ")}. Charters: ${CHARTERS.map((c) => c.slug).join(", ")}`);
  process.exit(2);
}
try {
  require.resolve("@e2e-dev/acp");
} catch {
  console.error(
    "The explorer's adapter is not installed. From the repo root:\n  npm i --no-save -w @tape/e2e @e2e-dev/acp@0.1.5 @agentclientprotocol/claude-agent-acp@0.115.0",
  );
  process.exit(2);
}
const e2e = join(dirname(require.resolve("e2e")), "cli/bin.js");

// One bash at a time: a second would delete the first one's evidence while it writes it.
await mkdir(OUT, { recursive: true });
const LOCK = join(OUT, ".lock");
try {
  closeSync(openSync(LOCK, "wx"));
} catch {
  const pid = Number(readFileSync(LOCK, "utf8"));
  const alive = (() => {
    try {
      return pid > 0 && process.kill(pid, 0);
    } catch {
      return false;
    }
  })();
  if (alive) {
    console.error(`A bug bash is already running (pid ${pid}).`);
    process.exit(2);
  }
}
writeFileSync(LOCK, String(process.pid));
process.on("exit", () => rmSync(LOCK, { force: true }));

const queue = CHARTERS.filter((c) => wanted.length === 0 || wanted.includes(c.slug));
// A full bash starts clean, so nothing from an earlier one reads as this one's.
if (wanted.length === 0)
  for (const c of CHARTERS)
    await rm(join(OUT, c.slug), { recursive: true, force: true }).then(() => rm(join(OUT, `${c.slug}.log`), { force: true }));

if (queue.some((c) => c.changedSince)) spawnSync("git", ["fetch", "--quiet", "origin", "main"], { stdio: "inherit" });
// The daemon serves the built UI: build this checkout's, as `npm run test:e2e` does, so the bash walks the code under review.
const build = spawnSync("npm", ["run", "build", "-w", "@tape/ui"], { cwd: "..", stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const running = new Set<ChildProcess>();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    // Stop taking charters and stop the running ones: each explore then closes its daemon, browser and Claude Code.
    stopping = true;
    queue.length = 0;
    for (const child of running) child.kill(signal);
  });

function explore({ slug, agent, goal, changedSince }: Charter): Promise<number | string> {
  const output = join(OUT, slug);
  const log = join(OUT, `${slug}.log`);
  const args = [e2e, "explore", ...(goal ? [goal] : []), "--config", "explore.config.ts", "--agent", agent, "--output", output];
  if (changedSince) args.push("--changed-since", changedSince);
  args.push("--max-steps", "15", "--timeout", "900000", "--video", "--reporter", "list,markdown");
  console.log(`▶ ${slug} (${agent}): e2e/${log}`);
  return rm(output, { recursive: true, force: true }).then(
    () =>
      new Promise((done) => {
        const file = createWriteStream(log);
        const env = { ...process.env, E2E_TELEMETRY_DISABLED: "1", E2E_DAEMON_LOG: join(OUT, `${slug}.daemon.log`) };
        const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
        running.add(child);
        child.stdout.pipe(file, { end: false });
        child.stderr.pipe(file, { end: false });
        child.on("error", (error) => file.write(`\nCould not start e2e: ${error.message}\n`));
        child.on("close", (code, signal) => {
          running.delete(child);
          file.end(() => done(code ?? signal ?? 4));
        });
      }),
  );
}

const results: { slug: string; code: number | string }[] = [];
const next = async (): Promise<void> => {
  const charter = queue.shift();
  if (!charter || stopping) return;
  const code = await explore(charter);
  results.push({ slug: charter.slug, code });
  console.log(`■ ${charter.slug}: ${label(code)}`);
  return next();
};
await Promise.all(Array.from({ length: PARALLEL }, next));

console.log(`\nThis bash's charters (in e2e/${OUT}: <slug>.log, <slug>/summary.md, screenshots and videos):`);
for (const { slug, code } of results) console.log(`  ${slug.padEnd(10)} ${label(code)}`);
console.log("\nFindings are leads, not bugs. Triage and prove each one: e2e/README.md → Bug bash.");
// 2 when a charter could not run as asked, 1 when one reported issues.
const codes = results.map(({ code }) => code);
process.exitCode = codes.some((c) => c !== 0 && c !== 1) ? 2 : codes.includes(1) ? 1 : 0;
