// `npm run explore` and `npm run bugbash` (bugbash.ts): an agent walks the viewer (agent.config.ts) and reports each
// defect it has evidence of. The agent is Claude Code on your own login (`claude`): the blanked variables keep it off
// any key, gateway or cloud provider set in your shell. Its adapter is no dependency, as it brings Claude Code's
// binary for every platform: install it first without saving (e2e/README.md → Explore).
import type { E2EConfig } from "e2e";
import agent from "./agent.config.ts";

type Executor = NonNullable<NonNullable<E2EConfig["agents"]>[string]>["executor"];
const adapter = "@e2e-dev/acp";
const SUBSCRIPTION = {
  ANTHROPIC_API_KEY: "",
  ANTHROPIC_AUTH_TOKEN: "",
  ANTHROPIC_BASE_URL: "",
  ANTHROPIC_CUSTOM_HEADERS: "",
  CLAUDE_CODE_USE_GATEWAY: "",
  CLAUDE_CODE_USE_BEDROCK: "",
  CLAUDE_CODE_USE_VERTEX: "",
  CLAUDE_CODE_USE_FOUNDRY: "",
};
const { claudeCode } = (await import(adapter)) as {
  claudeCode(options: { model?: string; env?: Record<string, string>; system?: string; name?: string }): Executor;
};

// What this viewer cannot do, what is seed data, and what the explorer misreads, so none of it comes back as a bug.
const context = [
  "This is Tape's viewer on an isolated daemon with a library of its own.",
  "Every recording is the same 30-second fixture under another title (or none): the same video, transcript, requests and console in each is seed data.",
  "There is no Ollama and no Apple Intelligence here, so Local AI titles offers only the basic engine.",
  "Nothing records here: Record and the extension's capture are out of reach.",
  "Copy actions write to the clipboard, which you cannot read; judge them by their confirmation.",
  "Never delete a recording unless the goal says to.",
  "Not bugs: the Failed chip counts failed requests plus console errors; posters lazy-load, so scroll and wait before calling one blank.",
].join(" ");

/** One stance per persona, the same model and budgets: a charter picks one with `--agent`. */
const persona = (name: string, system?: string) => ({
  executor: claudeCode({ model: "sonnet", env: SUBSCRIPTION, name, ...(system && { system }) }),
  maxSteps: 40,
  maxModelCalls: 40,
  context,
});

export default {
  ...agent,
  // The suites' tests, so a repro can use their fixtures, plus the bug bash's repros (e2e/README.md → Bug bash).
  tests: ["daemon/**/*.e2e.ts", "bugbash/**/*.e2e.ts"],
  output: ".e2e/explore",
  retries: 0,
  agents: {
    default: persona("default"),
    skeptic: persona(
      "skeptic",
      "Distrust every number, time, count, status and title on screen; cross-check each against every other place it appears.",
    ),
    fuzzer: persona("fuzzer", "At every input, run the goal's input matrix before anything else, judging each entry before the next."),
  },
} satisfies E2EConfig;
