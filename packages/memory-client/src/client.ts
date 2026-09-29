import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import * as schema from './schema.js';
export interface CallOptions { signal?: AbortSignal; requestId?: string }
export interface ClientOptions { baseUrl: string; token?: string; authorize?: (request: Request) => Promise<Request>; requestTimeoutMs?: number; fetch?: typeof fetch }
export class MemoryClientError extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly retryable: boolean, options?: ErrorOptions) { super(message, options); this.name = 'MemoryClientError'; }
}
export class MemoryClient {
  private readonly base: URL;
  private readonly fetch: typeof fetch;
  private readonly timeout: number;
  constructor(private readonly options: ClientOptions) {
    this.base = new URL(options.baseUrl.endsWith('/') ? options.baseUrl : options.baseUrl + '/');
    if (!['http:', 'https:'].includes(this.base.protocol) || this.base.username || this.base.password || this.base.search || this.base.hash) throw new Error('Memory URL must be HTTP(S) without credentials, query or fragment');
    if (Boolean(options.token) === Boolean(options.authorize) || /[\r\n]/.test(options.token ?? '')) throw new Error('Exactly one memory authentication method is required');
    this.fetch = options.fetch ?? globalThis.fetch; this.timeout = options.requestTimeoutMs ?? 10000;
    if (!Number.isSafeInteger(this.timeout) || this.timeout <= 0) throw new Error('Memory timeout must be a positive integer');
  }
  identity(options?: CallOptions) { return this.call('identity', undefined, schema.identityResponse, options); }
  agents(options?: CallOptions) { return this.call('agents', undefined, schema.agentsResponse, options); }
  context(options?: CallOptions) { return this.call('context', undefined, schema.contextResponse, options); }
  /** Bounded context for the target namespace: self, or the carlos namespace with a read grant. */
  contextFor(agent: string, options?: CallOptions) { return this.call(`context?agent=${encodeURIComponent(schema.agentId.parse(agent))}`, undefined, schema.contextResponse, options); }
  /** Enqueue a manual dream for the self namespace, or the carlos namespace with a dream grant. */
  dream(input?: schema.DreamRequest, options?: CallOptions) { return this.call('dream', schema.dreamRequest.parse(input ?? {}), schema.dreamResponse, options); }
  status(options?: CallOptions) { return this.call('status', undefined, schema.statusResponse, options); }
  search(input: schema.SearchRequest, options?: CallOptions) { return this.call('search', schema.searchRequest.parse(input), schema.searchResponse, options); }
  get(input: schema.GetRequest, options?: CallOptions) { return this.call('get', schema.getRequest.parse(input), schema.getResponse, options); }
  write(input: schema.WriteRequest, options?: CallOptions) { return this.call('write', schema.writeRequest.parse(input), schema.writeResponse, options); }
  delete(input: schema.DeleteRequest, options?: CallOptions) { return this.call('delete', schema.deleteRequest.parse(input), schema.deleteResponse, options); }
  flushCheckpoint(id: string, options?: CallOptions) { return this.call(`sessions/${encodeURIComponent(schema.sessionId.parse(id))}/flush`, undefined, schema.flushCheckpointResponse, options); }
  saveFlushCheckpoint(input: z.input<typeof schema.flushCheckpointRequest>, options?: CallOptions) { return this.call('sessions/flush', schema.flushCheckpointRequest.parse(input), schema.flushCheckpointResponse, options); }
  private async body(response: Response): Promise<unknown> {
    const reader = response.body?.getReader(); if (!reader) throw new MemoryClientError('invalid_response', 'Empty memory response', response.status, false);
    const chunks: Uint8Array[] = []; let length = 0;
    for (;;) { const next = await reader.read(); if (next.done) break; length += next.value.length; if (length > 98304) { await reader.cancel(); throw new MemoryClientError('invalid_response', 'Memory response exceeded 96 KiB', response.status, false); } chunks.push(next.value); }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch (cause) { throw new MemoryClientError('invalid_response', 'Memory server returned invalid JSON', response.status, false, { cause }); }
  }
  private async call<T>(route: string, input: unknown, output: z.ZodType<T>, options: CallOptions = {}): Promise<T> {
    const requestId = options.requestId ?? randomUUID();
    const timeout = AbortSignal.timeout(this.timeout); const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const serialized = input === undefined ? undefined : JSON.stringify(input);
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      try {
        let request = new Request(new URL(`v1/${route}`, this.base), { method: input === undefined ? 'GET' : 'POST', signal, headers: { ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}), accept: 'application/json', 'content-type': 'application/json', 'idempotency-key': requestId }, body: serialized, redirect: 'error' });
        if (this.options.authorize) request = await this.options.authorize(request);
        const response = await this.fetch(new URL(request.url), {
          method: request.method, signal: request.signal, headers: Object.fromEntries(request.headers),
          ...(serialized === undefined ? {} : { body: await request.text() }), redirect: 'error',
        });
        if (!response.ok) {
          const retryable = [429, 502, 503, 504].includes(response.status);
          if (retryable && attempt < 2) { await response.body?.cancel(); await delay(attempt === 0 ? 250 : 1000, undefined, { signal }); continue; }
          const parsed = schema.errorResponse.safeParse(await this.body(response));
          if (!parsed.success) throw new MemoryClientError('invalid_response', `Memory server returned HTTP ${response.status}`, response.status, retryable);
          throw new MemoryClientError(parsed.data.error.code, parsed.data.error.message, response.status, retryable);
        }
        const result = output.safeParse(await this.body(response));
        if (!result.success) throw new MemoryClientError('invalid_response', 'Memory response did not match the API schema', response.status, false, { cause: result.error });
        return result.data;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (error instanceof MemoryClientError) throw error;
        if (attempt === 2) throw new MemoryClientError('transport', 'Memory service could not be reached', 0, true, { cause: error });
        await delay(attempt === 0 ? 250 : 1000, undefined, { signal });
      }
    }
    throw new Error('Unreachable memory retry state');
  }
}
