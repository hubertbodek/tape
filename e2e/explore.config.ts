// `npm run explore -w @tape/e2e -- "<goal>"`: an agent walks the viewer (agent.config.ts) and reports each defect it
// has evidence of. The agent is Claude Code on your own login (`claude`); the empty ANTHROPIC_API_KEY keeps it off
// any key in your shell. Its adapter is no dependency, as it brings Claude Code's binary for every platform: install
// it first without saving (e2e/README.md → Explore).
import type { E2EConfig } from "e2e";
import agent from "./agent.config.ts";

type Executor = NonNullable<NonNullable<E2EConfig["agents"]>[string]>["executor"];
const adapter = "@e2e-dev/acp";
const { claudeCode } = (await import(adapter)) as {
  claudeCode(options: { model?: string; env?: Record<string, string> }): Executor;
};

export default {
  ...agent,
  output: ".e2e/explore",
  agents: { default: { executor: claudeCode({ model: "sonnet", env: { ANTHROPIC_API_KEY: "" } }) } },
} satisfies E2EConfig;
