// Swaps the daemon for a fixture when the dev server is opened with `?data=<name>`. Never part of a production build:
// api.ts imports this module only behind `import.meta.env.DEV`.
import { recordingRef, viewerPathFor } from "@tape/daemon/refs";
import { fold } from "@tape/daemon/search";
import type { api as realApi, AgentStatus, IndexedEvent, OcrFrame, Recording, SearchHit, TranscriptSegment } from "../api.ts";
import { DATASETS, demoMachines, demoSettings, fixtures, posters, setupOf, type Dataset } from "./fixtures.ts";

const hostPath = (url: string) => {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
};

/** The lines the daemon's index holds for a recording (core/search-index.ts), in its order: title, then by time. */
function searchLines(
  r: Recording,
  transcript: TranscriptSegment[] = [],
  events: IndexedEvent[] = [],
  ocr: OcrFrame[] = [],
): Array<{ ms: number; source: SearchHit["source"]; event?: number; snippet: string }> {
  const lines: Array<{ ms: number; source: SearchHit["source"]; event?: number; snippet: string }> = [];
  for (const s of transcript) lines.push({ ms: s.startMs, source: "voice", snippet: s.text });
  for (const e of events) {
    const line =
      e.kind === "navigation" || e.kind === "tab"
        ? { source: "page" as const, snippet: hostPath(e.url) }
        : e.kind === "click" && e.text
          ? { source: "click" as const, snippet: `Clicked "${e.text}"` }
          : e.kind === "console" && (e.level === "error" || e.level === "warn")
            ? { source: e.level === "error" ? ("error" as const) : ("warning" as const), snippet: e.message }
            : e.kind === "network" && ((e.status ?? 0) >= 400 || e.error)
              ? { source: "request" as const, snippet: `${e.method} ${hostPath(e.url)} → ${e.status ?? e.error}` }
              : null;
    if (line) lines.push({ ms: e.ms, event: e.index, ...line });
  }
  for (const frame of ocr) for (const text of frame.text.split("\n")) lines.push({ ms: frame.ms, source: "screen", snippet: text });
  lines.sort((a, b) => a.ms - b.ms);
  return r.title ? [{ ms: -1, source: "title", snippet: r.title }, ...lines] : lines;
}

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
    // Fixtures have no index: the daemon's substring scan over the lines it would index, each hit at its own event
    // or moment, the best `limit` (50 by default) of `kind`. A query starting with "!" fails, to show the error state;
    // "!offline" as fetch fails when the daemon does not answer.
    search: (query, { limit = 50, kind } = {}) => {
      if (query.trim() === "!offline") return new Promise((_, rej) => setTimeout(() => rej(new TypeError("Failed to fetch")), 120));
      if (query.trim().startsWith("!")) return fail("the search index is busy");
      const needle = fold(query.trim());
      const pool = kind ? f.recordings.filter((r) => (r.kind ?? "recording") === kind) : f.recordings;
      const results = pool.flatMap((r) => {
        const hits = searchLines(r, f.transcript[r.id], f.events[r.id], f.ocr?.[r.id])
          .filter((l) => fold(l.snippet).includes(needle))
          .map(({ ms, source, event: index, snippet }) => {
            // As the daemon: a recording still processing can renumber its events, so its hits point at moments.
            const event = r.status === "ready" ? index : undefined;
            const anchor = event !== undefined ? { eventIndex: event } : ms >= 0 ? { atMs: ms } : {};
            return {
              source,
              ...(ms >= 0 && { atMs: ms }),
              ...(event !== undefined && { event }),
              snippet,
              ref: recordingRef(r, ms < 0 ? { slug: true } : anchor),
              viewerPath: viewerPathFor(r.id, anchor),
            };
          });
        if (!hits.length) return [];
        return [
          {
            id: r.id,
            ...(r.number !== undefined && { number: r.number }),
            ...(r.title && { title: r.title }),
            createdAt: r.createdAt,
            match: "substring" as const,
            hits: hits.slice(0, 50),
            totalHits: hits.length,
          },
        ];
      });
      return later({ mode: "substring" as const, results: results.slice(0, limit), total: results.length });
    },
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
    machines: () => later(f.machines ?? demoMachines),
    // The daemon's own configs come from remoteAgentSetup (agents.ts); two are enough to show the shapes.
    addMachine: (name) => {
      const view = (f.machines ??= structuredClone(demoMachines));
      if (view.route.state === "failed") return fail(view.route.error ?? "failed", 400);
      if (view.machines.some((m) => m.name === name))
        return fail(`${name} is already on the list. Remove it first to get a new token.`, 400);
      const machine = {
        id: Math.random().toString(16).slice(2, 14).padEnd(12, "0"),
        name,
        createdAt: new Date().toISOString(),
      };
      view.machines.push(machine);
      const url = view.route.url ?? "https://studio.tail1234.ts.net:47824/mcp";
      const auth = `Bearer tape-${"0123456789abcdef".repeat(4)}`;
      const manual = {
        kind: "command" as const,
        text: `claude mcp add -s user --transport http tape ${url} --header 'Authorization: ${auth}'`,
      };
      const json = JSON.stringify({ mcpServers: { tape: { url, headers: { Authorization: auth } } } }, null, 2);
      return later(
        {
          machine,
          url,
          agents: [
            { id: "claude-code" as const, name: "Claude Code", manual },
            { id: "cursor" as const, name: "Cursor", manual: { kind: "json" as const, file: "~/.cursor/mcp.json", text: json } },
          ],
        },
        400,
      );
    },
    removeMachine: (id) => {
      const view = (f.machines ??= structuredClone(demoMachines));
      view.machines = view.machines.filter((m) => m.id !== id);
      return later({ ok: true });
    },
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
