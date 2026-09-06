import { stream } from '@earendil-works/pi-ai/api/openai-responses';
import type { Model } from '@earendil-works/pi-ai';

export interface CompletionRequest { agentId: string; message: string; extraSystemPrompt?: string; model?: string; timeoutMs?: number; signal?: AbortSignal }
export interface CompletionOptions {
  baseUrl: string; token: string; model: string; contextWindow: number;
  agents: Record<string, { dream_model?: string }>;
  fetch?: typeof fetch;
}
const positiveInteger = (...values: unknown[]) => values.find(value => Number.isSafeInteger(value) && Number(value) > 0) as number | undefined;
const nonEmptyString = (...values: unknown[]) => values.find(value => typeof value === 'string' && value.length > 0) as string | undefined;
export function gatewayApiBase(baseUrl: string) { const trimmed = baseUrl.replace(/\/+$/, ''); return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`; }

/** The bridge's verified catalog aliases, reduced to fields used by tool-free completion. */
export function parseCompletionCatalog(value: unknown, baseUrl: string, fallbackContext: number): Map<string, Model<'openai-responses'>> {
  const document = value as { data?: unknown; models?: unknown } | null;
  let entries: Array<{ key?: string; value: unknown }>;
  if (Array.isArray(document?.data)) entries = document.data.map(value => ({ value }));
  else if (document?.models !== null && typeof document?.models === 'object' && !Array.isArray(document.models)) entries = Object.entries(document.models as Record<string, unknown>).map(([key, value]) => ({ key, value }));
  else throw new Error('Invalid Gateway catalog');
  const models = new Map<string, Model<'openai-responses'>>();
  for (const entry of entries) {
    if (entry.value === null || typeof entry.value !== 'object' || Array.isArray(entry.value)) continue;
    const row = entry.value as Record<string, unknown>;
    const id = nonEmptyString(entry.key, row.id); if (!id) continue;
    models.set(id, {
      id, name: nonEmptyString(row.name, row.display_name, row.displayName) ?? id,
      api: 'openai-responses', provider: 'llm-gateway', baseUrl: gatewayApiBase(baseUrl), reasoning: true, input: ['text'],
      contextWindow: positiveInteger(row.contextWindow, row.context_window, row.context_length, row.max_input_tokens) ?? fallbackContext,
      maxTokens: positiveInteger(row.maxOutputTokens, row.max_output_tokens, row.max_tokens, row.maxTokens) ?? 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsDeveloperRole: false },
    });
  }
  if (!models.size) throw new Error('Gateway catalog contains no usable models');
  return models;
}

async function boundedJson(response: Response) {
  const reader = response.body?.getReader(); if (!reader) throw new Error('Empty Gateway catalog');
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) { const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.length; if (bytes > 2 * 1024 * 1024) throw new Error('Gateway catalog exceeds 2 MiB'); chunks.push(chunk.value); }
  } finally { await reader.cancel(); }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

export class GatewayCompletion {
  private models?: Map<string, Model<'openai-responses'>>;
  private fetchedAt = 0;
  constructor(private readonly options: CompletionOptions) {
    const url = new URL(options.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !options.token || /\s/.test(options.token)) throw new Error('Explicit valid gateway endpoint and token required');
  }
  private async catalog(signal: AbortSignal) {
    if (this.models && Date.now() - this.fetchedAt < 900000) return this.models;
    const response = await (this.options.fetch ?? fetch)(`${gatewayApiBase(this.options.baseUrl)}/models`, { signal, headers: { authorization: `Bearer ${this.options.token}` }, redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Gateway catalog returned HTTP ${response.status}`); }
    const models = parseCompletionCatalog(await boundedJson(response), this.options.baseUrl, this.options.contextWindow);
    this.models = models; this.fetchedAt = Date.now(); return models;
  }
  forSweep(signal: AbortSignal) { return { complete: (request: CompletionRequest) => this.complete(request, signal) }; }
  async complete(request: CompletionRequest, parent?: AbortSignal): Promise<{ text: string }> {
    const agent = this.options.agents[request.agentId]; if (!agent) throw new Error('Unknown inference agent');
    const timeoutMs = Math.min(60000, Math.max(1, Math.floor(request.timeoutMs ?? 60000)));
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([timeout, ...[parent, request.signal].filter((value): value is AbortSignal => value !== undefined)]);
    signal.throwIfAborted();
    const selected = request.model ?? agent.dream_model ?? this.options.model;
    const model = (await this.catalog(signal)).get(selected);
    if (!model) throw new Error('Requested model is unavailable');
    // UTF-8 bytes are a conservative token upper bound for an unknown catalog
    // tokenizer; include message framing and always reserve the full output cap.
    const inputBound = Buffer.byteLength(request.message) + Buffer.byteLength(request.extraSystemPrompt ?? '') + 128;
    if (inputBound + 4096 > model.contextWindow) throw new Error('Dream completion exceeds model context capacity');
    const result = await stream(model, {
      systemPrompt: request.extraSystemPrompt ?? '',
      messages: [{ role: 'user', content: request.message, timestamp: Date.now() }],
    }, {
      apiKey: this.options.token, signal, timeoutMs, maxRetries: 0, maxTokens: Math.min(4096, model.maxTokens),
      reasoningEffort: 'medium', cacheRetention: 'none', fetch: this.options.fetch,
    }).result();
    signal.throwIfAborted();
    if (result.stopReason === 'error' || result.stopReason === 'aborted') throw new Error('Dream completion failed');
    const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
    if (!text.trim()) throw new Error('Dream completion returned no text');
    return { text };
  }
}
