// Swaps the daemon for a fixture when the dev server is opened with `?data=<name>`. Never part of a production build:
// api.ts imports this module only behind `import.meta.env.DEV`.
import type { api as realApi, AgentStatus, Recording } from "../api.ts";
import { DATASETS, demoSettings, fixtures, posters, setupOf, type Dataset } from "./fixtures.ts";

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
    // A rough stand-in for the daemon's count: an overview line per event, plus the header.
    tokens: (id) => later({ tokens: 120 + (f.events[id]?.length ?? 0) * 30 }),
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
    setup: () => later(setupOf(f)),
    settings: () => later(f.settings ?? demoSettings),
    saveSettings: (patch) => {
      const next = { ...(f.settings ?? demoSettings) };
      // Like the daemon: a retention chosen in Settings applies now, so the grace period ends.
      if (patch.retentionDays !== undefined) {
        next.retentionDays = patch.retentionDays;
        delete next.retentionStartsAt;
      }
      if (patch.dismissNotice) delete next.notice;
      f.settings = next;
      return later(next);
    },
    server: () => later(f.server ?? { connected: false, mode: "manual" }),
    saveServer: (body) => {
      if (body.url !== undefined) {
        // The fixture's way to show a refusal: any token that says so.
        if (body.token?.includes("wrong"))
          return fail("The server refused the token (this token is unknown or was revoked). Check Settings → Server.");
        f.server = {
          connected: true,
          url: body.url.replace(/\/+$/, ""),
          mode: f.server?.mode ?? "manual",
          info: {
            name: "tape-server",
            version: "0.1.0",
            freeBytes: 812_000_000_000,
            recordings: 0,
            token: { name: "Owner", kind: "owner" },
          },
        };
      }
      if (body.mode && f.server?.connected) f.server = { ...f.server, mode: body.mode };
      return later(f.server ?? { connected: false, mode: "manual" });
    },
    disconnectServer: () => {
      f.server = { connected: false, mode: "manual" };
      for (const r of f.recordings) delete r.upload;
      return later(f.server);
    },
    send: (id) => {
      const r = find(id);
      if (!r) return fail(`recording ${id} not found`);
      r.upload = { state: "queued", readable: false, ref: `tape://r/${id}` };
      return later(r.upload);
    },
    cancelSend: (id) => {
      const r = find(id);
      if (r) delete r.upload;
      return later({ ok: true });
    },
    serverTokens: () => later(f.tokens ?? []),
    mintToken: (name) => {
      const token = { id: "9a8b7c6d5e4f", name, kind: "read" as const, createdAt: new Date().toISOString() };
      f.tokens = [...(f.tokens ?? []), token];
      const secret = `tape-${"0123456789abcdef".repeat(4)}`;
      const url = `${f.server?.url ?? "http://nas.local:47830"}/mcp`;
      const headers = { Authorization: `Bearer ${secret}` };
      return later({
        token: { ...token, secret },
        url,
        agents: [
          {
            id: "claude-code" as const,
            name: "Claude Code",
            manual: {
              kind: "command" as const,
              text: `claude mcp add -s user --transport http tape ${url} --header 'Authorization: Bearer ${secret}'`,
            },
          },
          {
            id: "cursor" as const,
            name: "Cursor",
            manual: {
              kind: "json" as const,
              file: "~/.cursor/mcp.json",
              text: JSON.stringify({ mcpServers: { tape: { url, headers } } }, null, 2),
            },
          },
        ],
      });
    },
    revokeToken: (id) => {
      f.tokens = (f.tokens ?? []).filter((t) => t.id !== id);
      return later({ ok: true });
    },
    // No fixtures for these yet: model downloads and diagnostics still talk to the daemon.
    downloadModels: real.downloadModels,
    pauseModels: real.pauseModels,
    diagnostics: real.diagnostics,
    videoUrl: () => "/__fixture/missing-video.mp4",
    posterUrl: (id) => posters[id] ?? "/__fixture/missing-poster.jpg",
    imageUrl: (id) => posters[id] ?? "/__fixture/missing-image.png",
  };
  return { api, dataset };
}
