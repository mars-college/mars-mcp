import { readFileSync } from 'node:fs';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hash } from './auth-store.js';
import { modelResponseText } from './extension-review.js';

interface Options { origin: URL; model?: string; key?: string }

export function toolEmbeddingEnvironment(env: NodeJS.ProcessEnv): Options | undefined {
  const url = env.MARS_TOOL_SEARCH_EMBEDDINGS_URL?.trim();
  if (!url) return;
  const origin = new URL(url);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname) || !['http:', 'https:'].includes(origin.protocol) ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error('MARS_TOOL_SEARCH_EMBEDDINGS_URL must be a loopback HTTP(S) origin');
  }
  const keyFile = env.MARS_TOOL_SEARCH_EMBEDDINGS_KEY_FILE?.trim();
  const key = keyFile ? readFileSync(keyFile, 'utf8').trim() : undefined;
  if (keyFile && !key) throw new Error('Tool embedding model key file is empty');
  return { origin, model: env.MARS_TOOL_SEARCH_EMBEDDINGS_MODEL?.trim() || undefined, key };
}

const prefix = 'Instruct: Given a request from a person, find the tool that can do it\nQuery: ';
const capacity = 1024;
function document(tool: Tool) {
  return [tool.name.replaceAll('_', ' '), tool.title, tool.description?.slice(0, 900)].filter(Boolean).join('\n');
}

function normalize(values: unknown, dimensions?: number) {
  if (!Array.isArray(values) || !values.length || values.length > 8192 || (dimensions && values.length !== dimensions) ||
      !values.every(Number.isFinite)) throw new Error('Invalid vector');
  const length = Math.hypot(...values);
  if (!length || !Number.isFinite(length)) throw new Error('Invalid vector norm');
  return Float32Array.from(values, n => n / length);
}

export class ToolEmbeddings {
  private readonly vectors = new Map<string, Float32Array>();
  private readonly pending = new Map<string, string>();
  private warming?: Promise<void>;
  private dimensions?: number;
  private retryAt = 0;
  private warned = false;

  constructor(private readonly options: Options, private readonly fetchModel = fetch) {}

  private async embed(input: string[]) {
    const { origin, model, key } = this.options;
    try {
      const response = await this.fetchModel(new URL('/v1/embeddings', origin), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
        headers: { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) },
        body: JSON.stringify({ model, input }),
      });
      if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error('Bad status'); }
      const { data } = JSON.parse(await modelResponseText(response, input.length * 256 * 1024));
      if (!Array.isArray(data) || data.length !== input.length) throw new Error('Invalid embedding count');
      const vectors: Float32Array[] = [];
      for (const { index, embedding } of data) {
        if (!Number.isInteger(index) || index < 0 || index >= input.length || vectors[index]) throw new Error('Invalid index');
        const vector = normalize(embedding, this.dimensions ?? vectors.find(Boolean)?.length);
        vectors[index] = vector;
      }
      this.dimensions = vectors[0]!.length;
      this.warned = false;
      return vectors;
    } catch {
      if (!this.warned) console.warn('[mars-mcp] Tool embeddings unavailable; using keyword search.');
      this.warned = true;
      this.retryAt = Date.now() + 30_000;
    }
  }

  warm(tools: Tool[]) {
    for (const tool of tools) {
      const text = document(tool), id = hash(text);
      if (!this.vectors.has(id) && this.pending.size < capacity) this.pending.set(id, text);
    }
    if (this.pending.size && Date.now() >= this.retryAt) {
      this.warming ??= this.drain().finally(() => { this.warming = undefined; });
    }
    return this.warming;
  }

  private async drain() {
    while (this.pending.size && Date.now() >= this.retryAt) {
      const batch = [];
      for (const entry of this.pending) {
        batch.push(entry);
        if (batch.length === 8) break;
      }
      const vectors = await this.embed(batch.map(([, text]) => text));
      if (!vectors) return;
      batch.forEach(([id], i) => {
        this.pending.delete(id);
        if (this.vectors.size >= capacity) this.vectors.delete(this.vectors.keys().next().value!);
        this.vectors.set(id, vectors[i]!);
      });
    }
  }

  // The cache stores no tool objects. Only the current caller's definitions become candidates.
  async rank(tools: Tool[], query: string) {
    const candidates = [];
    const missing = [];
    for (const tool of tools) {
      const vector = this.vectors.get(hash(document(tool)));
      if (vector) candidates.push({ tool, vector });
      else missing.push(tool);
    }
    if (missing.length) void this.warm(missing);
    if (!candidates.length || Date.now() < this.retryAt) return [];
    const result = await this.embed([prefix + query]);
    if (!result) return [];
    const target = result[0]!;
    return candidates.map(({ tool, vector }) => {
      let score = 0;
      for (let i = 0; i < vector.length; i++) score += vector[i]! * target[i]!;
      return { tool, score };
    }).sort((a, b) => b.score - a.score).slice(0, 20).map(item => item.tool);
  }
}

export function fuseRanks(keyword: Tool[], semantic: Tool[]) {
  const scores = new Map<Tool, number>();
  for (const list of [keyword, semantic]) list.slice(0, 20).forEach((tool, i) => {
    scores.set(tool, (scores.get(tool) ?? 0) + 1 / (11 + i));
  });
  const ranked = [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!);
  const selected = new Set(semantic.slice(0, 3));
  for (const tool of ranked) {
    if (selected.size === 5) break;
    selected.add(tool);
  }
  return ranked.filter(tool => selected.has(tool));
}
