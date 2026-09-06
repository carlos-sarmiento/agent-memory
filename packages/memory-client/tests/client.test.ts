import { describe, it, expect, vi } from 'vitest';
import { MemoryClient } from '../src/client.js';
import { writeRequest, searchRequest } from '../src/schema.js';
const identity = { agent_id: 'a', api_version: 1 };
describe('memory HTTP client (synthetic transport fixtures)', () => {
  it('preserves the idempotency key when retrying a failed transport', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('connection reset')).mockResolvedValueOnce(Response.json(identity));
    const client = new MemoryClient({ baseUrl: 'https://memory.test/', token: 'secret', fetch: fetcher });
    expect(await client.identity({ requestId: 'stable' })).toEqual(identity);
    expect(fetcher.mock.calls).toHaveLength(2);
    for (const [url, options] of fetcher.mock.calls) {
      expect(String(url)).toBe('https://memory.test/v1/identity');
      expect(options?.headers).toMatchObject({ 'idempotency-key': 'stable', authorization: 'Bearer secret' });
    }
  });
  it('does not retry an ownership denial', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code: 'forbidden', message: 'wrong owner', retryable: false } }, { status: 403 }));
    const client = new MemoryClient({ baseUrl: 'https://memory.test', token: 'secret', fetch: fetcher });
    await expect(client.identity()).rejects.toMatchObject({ code: 'forbidden', status: 403 }); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid server responses instead of inventing empty memories', async () => {
    const client = new MemoryClient({ baseUrl: 'https://memory.test', token: 'secret', fetch: async () => Response.json({ matches: [] }) });
    await expect(client.search({ query: 'hello' })).rejects.toMatchObject({ code: 'invalid_response' });
  });
  it('propagates cancellation before any request', async () => {
    const fetcher = vi.fn<typeof fetch>(); const client = new MemoryClient({ baseUrl: 'https://memory.test', token: 'secret', fetch: fetcher });
    const signal = AbortSignal.abort(new Error('cancelled'));
    await expect(client.identity({ signal })).rejects.toThrow('cancelled'); expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects model-supplied ownership and incomplete update contracts', () => {
    expect(writeRequest.safeParse({ operation: 'create', content: 'x', agent: 'foreign' }).success).toBe(false);
    expect(writeRequest.safeParse({ operation: 'append', path: 'MEMORY.md', content: 'x' }).success).toBe(false);
    expect(searchRequest.parse({ query: '  decision  ' })).toEqual({ query: 'decision', limit: 6, min_score: 0.35 });
  });
});
