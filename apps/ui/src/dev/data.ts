// Swaps the daemon for a fixture when the dev server is opened with `?data=<name>`. Never part of a production build:
// api.ts imports this module only behind `import.meta.env.DEV`.
import type { api as realApi, AgentStatus, Recording } from "../api.ts";
import { DATASETS, fixtures, posters, type Dataset } from "./fixtures.ts";

export function datasetFromUrl(): Dataset | null {
  const name = new URLSearchParams(location.search).get("data");
  return DATASETS.includes(name as Dataset) ? (name as Dataset) : null;
}

type Api = typeof realApi;

const later = <T>(value: T, ms = 120): Promise<T> => new Promise((r) => setTimeout(() => r(structuredClone(value)), ms));
const fail = (message: string, ms = 120): Promise<never> => new Promise((_, rej) => setTimeout(() => rej(new Error(message)), ms));

export function withFixtures(real: Api): { api: Api; dataset: Dataset | null } {
  const dataset = datasetFromUrl();
  if (!dataset) return { api: real, dataset };
  const f = fixtures[dataset];
  const find = (id: string): Recording | undefined => f.recordings.find((r) => r.id === id);
  const api: Api = {
    health: () => later(f.health),
    recordings: () => later(f.recordings),
    recording: (id) => {
      const r = find(id);
      return r ? later(r) : fail(`recording ${id} not found`);
    },
    events: (id) => later(f.events[id] ?? []),
    transcript: (id) => later(f.transcript[id] ?? []),
    ocr: (id) => later(f.ocr?.[id] ?? []),
    redactions: (id) => later(f.redactions?.[id] ?? []),
    updateRedactions: (id, patch) => {
      const list = (f.redactions ??= {})[id] ?? [];
      for (const r of list) if (patch.enabled && r.id in patch.enabled) r.enabled = patch.enabled[r.id]!;
      const kept = list.filter((r) => !(r.source === "manual" && patch.remove?.includes(r.id)));
      for (const [i, a] of (patch.add ?? []).entries()) {
        const durationMs = find(id)?.durationMs ?? 0;
        kept.push({
          id: `m${Date.now()}${i}`,
          kind: "manual",
          box: a.box,
          fromMs: a.fromMs ?? 0,
          toMs: a.toMs ?? durationMs,
          enabled: true,
          source: "manual",
        });
      }
      f.redactions[id] = kept;
      return later(kept);
    },
    rename: (id, title) => {
      const r = find(id);
      if (!r) return fail(`recording ${id} not found`);
      r.title = title.slice(0, 200) || undefined;
      return later(r);
    },
    remove: (id) => {
      const i = f.recordings.findIndex((r) => r.id === id);
      if (i < 0) return fail(`recording ${id} not found`);
      f.recordings.splice(i, 1);
      return later({ ok: true });
    },
    agents: () => later(f.agents, 400),
    installAgent: (id) =>
      dataset === "worst"
        ? fail(
            `Command failed: claude mcp add -s user tape -- /Users/aleksandra.wisniewska-kowalczyk/.nvm/versions/node/v22.18.0/bin/node /Users/aleksandra.wisniewska-kowalczyk/Developer/worktrees/tape/apps/daemon/src/mcp/main.ts\nMCP server tape already exists in user config (/Users/aleksandra.wisniewska-kowalczyk/.claude.json). Remove it first with: claude mcp remove -s user tape`,
            800,
          )
        : later(
            {
              ...(f.agents.agents.find((a) => a.id === id) as AgentStatus),
              connection: "connected",
            },
            800,
          ),
    titles: () =>
      later({
        active: "deterministic",
        apple: { supported: false, available: false },
        ollama: {
          url: "http://127.0.0.1:11434",
          installed: true,
          running: true,
          models: [],
          selectedModel: null,
          modelLocked: false,
          recommendedModel: "gemma3:4b",
          recommendedSize: "~3.3 GB",
          pulling: null,
        },
        setup: {
          command: "ollama pull gemma3:4b",
          agentPrompt:
            "Set up local AI titles for Tape on this Mac. Ollama is already running at http://127.0.0.1:11434. Run `ollama pull gemma3:4b` and verify `curl -s http://127.0.0.1:11434/api/tags` lists it. Tape detects the model automatically; no config change is needed.",
        },
      }),
    selectTitleModel: (model) =>
      later({
        active: "ollama",
        model: model ?? "gemma3:4b",
        apple: { supported: false, available: false },
        ollama: {
          url: "http://127.0.0.1:11434",
          installed: true,
          running: true,
          models: ["gemma3:4b", ...(model && model !== "gemma3:4b" ? [model] : [])],
          selectedModel: model,
          modelLocked: false,
          recommendedModel: "gemma3:4b",
          recommendedSize: "~3.3 GB",
          pulling: null,
        },
        setup: {
          command: "ollama pull gemma3:4b",
          agentPrompt:
            "Set up local AI titles for Tape on this Mac. Ollama is already running at http://127.0.0.1:11434. Run `ollama pull gemma3:4b` and verify `curl -s http://127.0.0.1:11434/api/tags` lists it. Tape detects the model automatically; no config change is needed.",
        },
      }),
    pullTitleModel: (model) =>
      later({
        active: "ollama",
        model: model ?? "gemma3:4b",
        apple: { supported: false, available: false },
        ollama: {
          url: "http://127.0.0.1:11434",
          installed: true,
          running: true,
          models: [model ?? "gemma3:4b"],
          selectedModel: null,
          modelLocked: false,
          recommendedModel: "gemma3:4b",
          recommendedSize: "~3.3 GB",
          pulling: null,
        },
        setup: {
          command: "ollama pull gemma3:4b",
          agentPrompt:
            "Set up local AI titles for Tape on this Mac. Ollama is already running at http://127.0.0.1:11434. Run `ollama pull gemma3:4b` and verify `curl -s http://127.0.0.1:11434/api/tags` lists it. Tape detects the model automatically; no config change is needed.",
        },
      }),
    // No fixtures for these yet: setup, settings, model downloads and diagnostics still talk to the daemon.
    setup: real.setup,
    settings: real.settings,
    saveSettings: real.saveSettings,
    downloadModels: real.downloadModels,
    pauseModels: real.pauseModels,
    diagnostics: real.diagnostics,
    videoUrl: () => "/__fixture/missing-video.mp4",
    posterUrl: (id) => posters[id] ?? "/__fixture/missing-poster.jpg",
  };
  return { api, dataset };
}
