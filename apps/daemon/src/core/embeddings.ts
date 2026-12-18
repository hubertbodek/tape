// Local text embeddings for semantic search (#92), from the same loopback-only Ollama that titles use (#79).
// Nothing leaves the machine: a non-loopback URL turns embeddings off, and search falls back to keywords.
import { isLoopbackUrl } from "./title.ts";

export const RECOMMENDED_EMBED_MODEL = "bge-m3";

/** Turns text into unit vectors. `query` and `document` differ for models trained with prefixes (e5, nomic). */
export interface Embedder {
  model: string;
  embed(texts: string[], kind: "query" | "document"): Promise<Float32Array[]>;
}

export interface EmbedderOptions {
  /** Local Ollama base URL (loopback only); null turns embeddings off. Defaults to TAPE_OLLAMA_URL or http://127.0.0.1:11434. */
  ollamaUrl?: string | null;
  /** A model to use without asking Ollama which are installed. Defaults to TAPE_EMBED_MODEL. */
  model?: string;
  probeTimeoutMs?: number;
  /** For embedding documents while indexing. */
  timeoutMs?: number;
  /** For embedding a query: a search waits this long at most before it answers with keywords alone. */
  queryTimeoutMs?: number;
}

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const EMBED_MODEL = /(?:embed|bge-|minilm|(?:^|[/:_-])(?:multilingual-)?e5(?:[:_-]|$)|gte-|paraphrase-)/i;
/** Ollama's cloud models run off this Mac; their names end in `cloud` (`…:cloud`, `…-cloud`). */
const CLOUD_MODEL = /[:-]cloud$/i;
/** Best first: multilingual models that handle a Polish voiceover searched in English. */
const PREFERENCE = [/bge-m3/i, /multilingual-e5/i, /embeddinggemma/i, /granite-embedding/i, /snowflake-arctic-embed2/i, /nomic-embed/i];

/**
 * The installed embedding models, best for mixed-language search first. Ollama lists a model's capabilities; an older
 * one that does not is judged by the name.
 */
export function embeddingModels(models: Array<{ name?: string; capabilities?: string[] }>): string[] {
  const rank = (name: string) => {
    const i = PREFERENCE.findIndex((re) => re.test(name));
    return i === -1 ? PREFERENCE.length : i;
  };
  return models
    .filter((m) => (Array.isArray(m.capabilities) ? m.capabilities.includes("embedding") : EMBED_MODEL.test(m.name ?? "")))
    .map((m) => m.name)
    .filter((n): n is string => typeof n === "string" && n.length > 0 && !CLOUD_MODEL.test(n))
    .sort((a, b) => rank(a) - rank(b));
}

function prefix(model: string, kind: "query" | "document"): string {
  if (/(?:^|[/:_-])(?:multilingual-)?e5(?:[:_-]|$)/i.test(model)) return kind === "query" ? "query: " : "passage: ";
  if (/nomic-embed/i.test(model)) return kind === "query" ? "search_query: " : "search_document: ";
  return "";
}

function normalize(v: number[]): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  return Float32Array.from(v, (x) => x / norm);
}

/**
 * An embedder backed by the local Ollama, or null when it is off, not running, or has no embedding model.
 * With `model` set it skips the probe: the first embed call then fails if Ollama is down.
 */
export async function ollamaEmbedder(opts: EmbedderOptions = {}): Promise<Embedder | null> {
  if (opts.ollamaUrl === null) return null;
  const url = (opts.ollamaUrl ?? process.env.TAPE_OLLAMA_URL ?? DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  if (!isLoopbackUrl(url)) return null;
  let model = opts.model ?? process.env.TAPE_EMBED_MODEL?.trim();
  if (!model) {
    try {
      const res = await fetch(`${url}/api/tags`, {
        redirect: "error",
        signal: AbortSignal.timeout(opts.probeTimeoutMs ?? 800),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        models?: Array<{ name?: string; capabilities?: string[] }>;
      };
      model = embeddingModels(body.models ?? [])[0];
    } catch {
      return null;
    }
  }
  if (!model || CLOUD_MODEL.test(model)) return null;
  const name = model;
  return {
    model: name,
    async embed(texts, kind) {
      if (texts.length === 0) return [];
      const res = await fetch(`${url}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: name,
          input: texts.map((t) => prefix(name, kind) + t),
          truncate: true,
        }),
        // A redirect could carry the text off this Mac: only the loopback address checked above is called.
        redirect: "error",
        signal: AbortSignal.timeout(kind === "query" ? (opts.queryTimeoutMs ?? 5_000) : (opts.timeoutMs ?? 60_000)),
      });
      if (!res.ok) throw new Error(`Ollama embed failed with HTTP ${res.status}`);
      const body = (await res.json()) as { embeddings?: unknown };
      const out = body.embeddings;
      if (!Array.isArray(out) || out.length !== texts.length || !out.every((v) => Array.isArray(v) && v.length > 0)) {
        throw new Error("Ollama returned no embeddings");
      }
      return (out as number[][]).map(normalize);
    },
  };
}
