// `npm run bugbash -w @tape/e2e [-- <slug>...]`: a bug bash on the viewer. One `e2e explore` per charter, four at a
// time, each on its own isolated daemon and library, through Claude Code on your own login (explore.config.ts).
// Findings are leads: triage and prove them as e2e/README.md → Bug bash says.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

interface Charter {
  readonly slug: string;
  /** A persona from explore.config.ts. */
  readonly agent: "default" | "skeptic" | "fuzzer";
  readonly goal: string;
  /** Explore only what the branch changed since its merge base with this ref. */
  readonly changedSince?: string;
}

// One area and one stance each, naming where to start. Add one for a feature the release touches.
const CHARTERS: readonly Charter[] = [
  {
    slug: "changed",
    agent: "default",
    goal: "Explore what this branch changed in the viewer and report anything broken, confusing or inconsistent",
    changedSince: "origin/main",
  },
  {
    slug: "library",
    agent: "skeptic",
    goal: "Starting at the library, check each recording card's title, date, duration and status chips against the recording's own page, then search and switch views; report any count, time or label that disagrees",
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
    goal: "Open the recording 'Checkout returns 500 on save' and go through its requests and console: filter them, open the failed request, jump to it in the video, and copy its link; check every count and status against the rows it summarizes",
  },
];

const OUT = ".e2e/bugbash";
const PARALLEL = 4;
const EXIT: Record<number, string> = {
  0: "no issue",
  1: "issues reported",
  2: "config or agent error",
  3: "environment error",
  130: "interrupted",
};

const wanted = process.argv.slice(2);
const unknown = wanted.filter((slug) => !CHARTERS.some((c) => c.slug === slug));
if (unknown.length > 0) {
  console.error(`No charter ${unknown.join(", ")}. Charters: ${CHARTERS.map((c) => c.slug).join(", ")}`);
  process.exit(2);
}
try {
  createRequire(import.meta.url).resolve("@e2e-dev/acp");
} catch {
  console.error(
    "The explorer's adapter is not installed. From the repo root:\n  npm i --no-save -w @tape/e2e @e2e-dev/acp@0.1.5 @agentclientprotocol/claude-agent-acp@0.115.0",
  );
  process.exit(2);
}

// The daemon serves the built UI: build this checkout's, so the bash walks the code under review.
const build = spawnSync("npm", ["run", "build", "-w", "@tape/ui"], { cwd: "..", stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const queue = CHARTERS.filter((c) => wanted.length === 0 || wanted.includes(c.slug));
await mkdir(OUT, { recursive: true });

function explore({ slug, agent, goal, changedSince }: Charter): Promise<number> {
  const output = join(OUT, slug);
  const log = join(OUT, `${slug}.log`);
  const args = ["e2e", "explore", goal, "--config", "explore.config.ts", "--agent", agent, "--output", output];
  if (changedSince) args.push("--changed-since", changedSince);
  args.push("--max-steps", "15", "--timeout", "900000", "--video", "--reporter", "list,markdown");
  console.log(`▶ ${slug} (${agent})`);
  return rm(output, { recursive: true, force: true }).then(
    () =>
      new Promise((done) => {
        const file = createWriteStream(log);
        const child = spawn("npx", args, { env: { ...process.env, E2E_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.pipe(file);
        child.stderr.pipe(file);
        child.on("close", (code) => file.end(() => done(code ?? 1)));
      }),
  );
}

const results: { slug: string; code: number }[] = [];
const next = async (): Promise<void> => {
  const charter = queue.shift();
  if (!charter) return;
  const code = await explore(charter);
  results.push({ slug: charter.slug, code });
  console.log(`■ ${charter.slug}: ${EXIT[code] ?? `exit ${code}`}`);
  return next();
};
await Promise.all(Array.from({ length: PARALLEL }, next));

console.log(`\nCharter results (logs and ${OUT}/<slug>/summary.md under e2e/):`);
for (const { slug, code } of results) console.log(`  ${slug.padEnd(10)} ${EXIT[code] ?? `exit ${code}`}  ${OUT}/${slug}.log`);
console.log("\nFindings are leads, not bugs. Triage and prove each one: e2e/README.md → Bug bash.");
process.exitCode = results.some(({ code }) => code !== 0) ? 1 : 0;
