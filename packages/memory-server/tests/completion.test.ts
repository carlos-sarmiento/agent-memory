import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { GatewayCompletion, parseCompletionCatalog } from '../src/completion.js';

// Synthetic wire fixture; live provider evidence is a separate gate.
function terminal(text: string) {
  return { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [
    { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'summary_text', text: 'Private reasoning.' }] },
    { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
  ], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } };
}
it('uses real Responses streaming with explicit auth, one system/user input, bounded output and no retries', async () => {
  const requests: Array<{ path: string; authorization?: string; body: any }> = [];
  let mode: 'ok' | 'error' | 'empty' | 'wait' = 'ok';
  const entered = Promise.withResolvers<void>();
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const part of request) chunks.push(part);
    requests.push({ path: request.url!, authorization: request.headers.authorization, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined });
    if (request.url === '/v1/models') { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ models: { MainModel: { context_length: 32768 } } })); return; }
    if (mode === 'error') { response.writeHead(503); response.end('Unavailable'); return; }
    if (mode === 'wait') { entered.resolve(); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const completed = terminal(mode === 'empty' ? '' : 'A durable memory.');
    const events: unknown[] = completed.response.output.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item: { ...item, content: [], summary: [] } },
      item.type === 'reasoning'
        ? { type: 'response.reasoning_summary_text.delta', output_index, delta: 'Private reasoning.' }
        : { type: 'response.output_text.delta', output_index, delta: mode === 'empty' ? '' : 'A durable memory.' },
      { type: 'response.output_item.done', output_index, item },
    ]);
    events.push(completed);
    response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const adapter = new GatewayCompletion({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'explicit-test-token', model: 'MainModel', contextWindow: 32768, agents: { a: {} } });
  const input = { agentId: 'a', message: 'Remember the orchard.', extraSystemPrompt: 'Consolidate evidence.' };
  try {
    expect(await adapter.complete(input)).toEqual({ text: 'A durable memory.' });
    expect(requests.map(request => request.path)).toEqual(['/v1/models', '/v1/responses']);
    expect(requests.every(request => request.authorization === 'Bearer explicit-test-token')).toBe(true);
    expect(requests[1]!.body).toMatchObject({ model: 'MainModel', stream: true, max_output_tokens: 4096, reasoning: { effort: 'medium' }, input: [{ role: 'system', content: 'Consolidate evidence.' }, { role: 'user', content: [{ type: 'input_text', text: input.message }] }] });
    expect(requests[1]!.body.tools ?? []).toEqual([]);
    await expect(adapter.complete({ ...input, message: '🌳'.repeat(9000) })).rejects.toThrow('capacity');
    expect(requests).toHaveLength(2);
    mode = 'error'; await expect(adapter.complete(input)).rejects.toThrow('failed'); expect(requests).toHaveLength(3);
    mode = 'empty'; await expect(adapter.complete(input)).rejects.toThrow('no text');
    mode = 'wait'; const controller = new AbortController();
    const pending = adapter.complete(input, controller.signal); await entered.promise; controller.abort();
    await expect(pending).rejects.toThrow();
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('maps both catalog formats and all bridge capacity aliases with the explicit fallback', () => {
  const models = parseCompletionCatalog({ data: [{ id: 'a', context_window: 64000, maxOutputTokens: 8192 }, { id: 'b' }] }, 'https://llm-gateway.example/v1', 32768);
  expect(models.get('a')).toMatchObject({ contextWindow: 64000, maxTokens: 8192, baseUrl: 'https://llm-gateway.example/v1' });
  expect(models.get('b')?.contextWindow).toBe(32768);
});

it('replays the actual MainModel Responses capture through the production adapter', async () => {
  const { readFile } = await import('node:fs/promises');
  const capture = JSON.parse(await readFile(new URL('./fixtures/gateway-live-response.json', import.meta.url), 'utf8'));
  expect(capture.source).toBe('live-provider'); expect(capture.embedding_dimensions).toBe(4096);
  const exchange = capture.exchanges[0]; expect(exchange.status).toBe(200);
  expect(exchange.request.tools ?? []).toEqual([]);
  const adapter = new GatewayCompletion({ baseUrl: 'https://recorded.invalid/v1', token: 'fixture-token', model: capture.completion_model, contextWindow: 32768, agents: { validation: {} }, fetch: async input => {
    if (new URL(String(input)).pathname.endsWith('/models')) return Response.json({ data: [{ id: capture.completion_model, context_window: 32768 }] });
    return new Response(exchange.body, { status: exchange.status, headers: { 'content-type': 'text/event-stream' } });
  } });
  expect(await adapter.complete({ agentId: 'validation', message: exchange.request.input[0].content[0].text })).toEqual({ text: capture.completion_text });
});
