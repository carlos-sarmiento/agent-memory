import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MemoryClient } from '@oripoto/memory-client';
import { startService } from '../src/service.js';
import { serviceConfigSchema } from '../src/config.js';
import { call as httpCall } from './support/gateway.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(enabled = true) {
  const root = await mkdtemp(join(tmpdir(), 'memory-mcp-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const agents = { a: { token: randomBytes(32).toString('base64url') }, b: { token: randomBytes(32).toString('base64url') } };
  const adminToken = randomBytes(32).toString('base64url');
  const config = serviceConfigSchema.parse({ repository_root: join(root, 'repo'), cache_root: join(root, 'cache'), agents: { a: { token_file: '/unused' }, b: { token_file: '/unused' } }, admin: { token_file: '/unused' }, dreaming: { enabled: false }, git: { enabled: false }, mcp: { enabled, allowed_origins: ['https://agents.example'] } });
  config.bind.host = '127.0.0.1'; config.bind.port = 0; config.admin.port = 0;
  const service = await startService({ config, agents, adminToken });
  cleanups.push(() => service.close());
  const base = `http://127.0.0.1:${(service.http.address() as { port: number }).port}`;
  const connect = async (agent: 'a' | 'b') => {
    const client = new Client({ name: 'memory-integration-test', version: '1.0.0' });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${agents[agent].token}` } } }));
    return client;
  };
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${agents.a.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
  return { base, agents, adminToken, service, connect, post };
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as Record<string, any>;
}

it('advertises and serves the packaged skill through authenticated MCP discovery', async () => {
  const f = await fixture();
  const init = await f.post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  expect((await init.json()).result.capabilities.extensions).toHaveProperty('io.modelcontextprotocol/skills');
  const listed = await f.post({ jsonrpc: '2.0', id: 2, method: 'skills/list', params: {} });
  const skill = (await listed.json()).result.skills[0];
  expect(skill.uri).toBe('skill://agent-memory/SKILL.md');
  const resources = await f.post({ jsonrpc: '2.0', id: 6, method: 'resources/list', params: {} });
  expect((await resources.json()).result.resources.map((resource: { uri: string }) => resource.uri)).toContain(skill.uri);
  const content = readFileSync(new URL('../skill/agent-memory/SKILL.md', import.meta.url), 'utf8');
  expect(skill.resources[0]).toMatchObject({ uri: skill.uri, digest: `sha256:${createHash('sha256').update(content).digest('hex')}`, size: Buffer.byteLength(content) });
  const read = await f.post({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: skill.uri } });
  expect((await read.json()).result.contents[0].text).toBe(content);
  expect((await f.post({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'skill://other/SKILL.md' } })).status).toBe(200);
  expect((await f.post({ jsonrpc: '2.0', id: 5, method: 'skills/list', params: {} }, { authorization: '' })).status).toBe(401);
});

it('accepts any Host behind the proxy and keeps Origin validation on the MCP route', async () => {
  const f = await fixture();
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'host-test', version: '1' } } };
  const body = JSON.stringify(init);
  const credential = { authorization: `Bearer ${f.agents.a.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  // The reverse proxy already routed /mcp by Host, so an alias, an internal name, a port or odd casing must never
  // reject a credentialed client; the bearer credential is the MCP trust boundary.
  for (const host of ['memory.example.com', 'memory.internal.example.com', 'evil.example.test', '127.0.0.1:8080', 'MEMORY.Example.COM']) {
    const response = await httpCall(f.base, '/mcp', { method: 'POST', headers: { ...credential, host }, body });
    expect(response.status, host).toBe(200);
    expect(response.json().result.serverInfo.name, host).toBe('agent-memory');
    // The bare path reaches the protected handler on the FIRST response: no redirect at all, so there is
    // nothing for the router to rebuild from the (untrusted) Host header.
    expect(response.status, `${host} first response`).toBeLessThan(300);
    expect(response.headers.location, host).toBeUndefined();
  }
  // A slash-suffixed MCP path is a plain 404 rather than a Host-derived absolute redirect to /mcp/.
  for (const path of ['/mcp/', '/mcp//']) {
    const response = await httpCall(f.base, path, { method: 'POST', headers: { ...credential, host: 'alias.example.test' }, body });
    expect(response.status, path).toBe(404);
    expect(response.headers.location, path).toBeUndefined();
  }
  // Origin validation is kept, and it is exact: only no Origin header at all, or exactly one Origin equal to
  // a configured origin byte-for-byte, is accepted. Everything else is refused before the MCP app runs.
  const refused: Array<[string, string | string[]]> = [
    ['disallowed Origin', 'https://evil.example'],
    ['slash-suffixed Origin', 'https://agents.example/'],
    ['Origin with a path', 'https://agents.example/ui'],
    ['null Origin', 'null'],
    ['insecure Origin', 'http://agents.example'],
    ['repeated Origin', ['https://agents.example', 'https://agents.example']],
    ['repeated differing Origin', ['https://agents.example', 'https://evil.example']],
  ];
  for (const [label, value] of refused) {
    const response = await httpCall(f.base, '/mcp', { method: 'POST', headers: { ...credential, host: 'memory.example.com', origin: value }, body });
    expect(response.status, label).toBe(403);
    expect(response.json().error.code, label).toBe('authorization');
  }
  // One exact Origin is accepted even under an alias Host: the Origin and Host rules stay independent.
  expect((await httpCall(f.base, '/mcp', { method: 'POST', headers: { ...credential, host: 'evil.example.test', origin: 'https://agents.example' }, body })).status).toBe(200);
  // Dropping the Host rule did not weaken authentication either.
  expect((await httpCall(f.base, '/mcp', { method: 'POST', headers: { host: 'memory.example.com', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body })).status).toBe(401);
});

it('returns compact search previews in both MCP content representations', async () => {
  const f = await fixture(); const client = await f.connect('a');
  const text = 'mcppaddingneedle synthetic fact.\n\n    code();';
  await call(client, 'memory_write', { operation: 'create', path: 'MEMORY.md', content: '\n'.repeat(800) + text + '\n'.repeat(800) });
  const result = await client.callTool({ name: 'memory_search', arguments: { query: 'mcppaddingneedle', min_score: 0 } });
  expect(result.isError).not.toBe(true);
  const structured = result.structuredContent as Record<string, any>;
  expect(structured.matches).toHaveLength(1);
  expect(structured.matches[0].snippet).toBe(text);
  const rendered = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text')!;
  expect(JSON.parse(rendered.text!).matches[0].snippet).toBe(text);
});

it('serves the official MCP client with shared REST storage, self scope, foreign reads, tags and dreaming recalls', async () => {
  const f = await fixture(); const a = await f.connect('a'); const b = await f.connect('b');
  const tools = (await a.listTools()).tools;
  expect(tools.map(tool => tool.name).sort()).toEqual(['memory_agents', 'memory_context', 'memory_delete', 'memory_dream', 'memory_get', 'memory_identity', 'memory_search', 'memory_status', 'memory_write']);
  expect(tools.find(tool => tool.name === 'memory_write')?.inputSchema.additionalProperties).toBe(false);
  expect(await call(a, 'memory_identity')).toEqual({ agent_id: 'a', api_version: 1 });
  expect(await call(a, 'memory_agents')).toEqual({ agents: ['a', 'b'] });
  await Promise.all([
    call(a, 'memory_write', { operation: 'create', path: 'MEMORY.md', content: 'Own orchard memory.', tags: ['project-orchard', 'shared'] }),
    call(b, 'memory_write', { operation: 'create', path: 'MEMORY.md', content: 'Foreign orchard memory.', tags: ['project-orchard', 'shared'] }),
  ]);
  expect((await call(a, 'memory_search', { query: 'orchard', min_score: 0 })).matches.map((m: any) => m.agent_id)).toEqual(['a']);
  const foreign = await call(a, 'memory_search', { query: 'orchard', agents: ['b'], min_score: 0 });
  expect(foreign.matches.map((m: any) => m.agent_id)).toEqual(['b']); expect(foreign.recall_recorded).toBe(false);
  expect((await call(a, 'memory_search', { query: 'orchard', agents: 'all', tags: ['project-orchard', 'shared'], min_score: 0 })).matches).toHaveLength(2);
  expect((await call(a, 'memory_search', { query: 'orchard', agents: 'all', tags: ['project-orchard', 'missing'], min_score: 0 })).matches).toEqual([]);
  expect((await call(a, 'memory_get', { agent: 'b', path: 'MEMORY.md' })).text).toContain('Foreign orchard');
  expect((await call(a, 'memory_context')).text).toContain('Own orchard');
  expect((await call(a, 'memory_context')).text).not.toContain('Foreign orchard');
  expect(await call(a, 'memory_status')).toMatchObject({ agent_id: 'a', ready: true });
  const rest = new MemoryClient({ baseUrl: f.base, token: f.agents.a.token });
  expect((await rest.get({ path: 'MEMORY.md' })).text).toContain('Own orchard');
  const note = await call(a, 'memory_write', { operation: 'create', content: 'Recall orchard evidence.' });
  expect((await call(a, 'memory_search', { query: 'orchard', min_score: 0 })).recall_recorded).toBe(false);
  await f.service.index.flushRecalls();
  expect(f.service.index.recallErrorCount()).toBe(0);
  expect((await rest.get({ path: note.path })).text).toContain('Recall orchard');
});

it('keeps identity isolated across concurrent stateless requests and reconnects', async () => {
  const f = await fixture(); const a = await f.connect('a'); const b = await f.connect('b');
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    expect((await call(i % 2 ? a : b, 'memory_identity')).agent_id).toBe(i % 2 ? 'a' : 'b');
  }));
  await a.close(); expect((await call(await f.connect('b'), 'memory_identity')).agent_id).toBe('b');
});

it('enforces own writes, revisions, validation and retry identity through MCP', async () => {
  const f = await fixture(); const a = await f.connect('a');
  const input = { operation: 'create', content: 'Retry orchard note.', request_id: 'stable-write' };
  const first = await call(a, 'memory_write', input);
  expect(await call(a, 'memory_write', input)).toEqual(first);
  expect((await a.callTool({ name: 'memory_write', arguments: { ...input, content: 'Different body' } })).isError).toBe(true);
  for (const invalid of [{ operation: 'create', agent: 'b', content: 'spoof' }, { operation: 'append', path: first.path, content: 'no revision' }, { operation: 'create', content: 'spoof', path: '../foreign.md' }]) {
    expect((await a.callTool({ name: 'memory_write', arguments: invalid })).isError).toBe(true);
  }
  const changed = await call(a, 'memory_write', { operation: 'append', path: first.path, expected_revision: first.revision, content: 'More orchard.' });
  expect((await a.callTool({ name: 'memory_delete', arguments: { path: first.path, expected_revision: first.revision } })).isError).toBe(true);
  expect((await a.callTool({ name: 'memory_delete', arguments: { path: first.path, expected_revision: changed.revision, agent: 'b' } })).isError).toBe(true);
  expect((await call(a, 'memory_delete', { path: first.path, expected_revision: changed.revision })).deleted).toBe(first.path);
  expect((await a.callTool({ name: 'memory_get', arguments: { path: first.path } })).isError).toBe(true);
  expect((await a.callTool({ name: 'admin_dream', arguments: {} })).isError).toBe(true);
});

it('requires agent authentication on every request and rejects browser origins, malformed bodies and unsupported methods', async () => {
  const f = await fixture(); const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  for (const token of ['', 'Bearer invalid', `Bearer ${f.adminToken}`]) expect((await f.post(list, { authorization: token })).status).toBe(401);
  expect((await f.post(list, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await f.post(list, { origin: 'null' })).status).toBe(403);
  expect((await f.post(list, { origin: 'https://agents.example' })).status).toBe(200);
  expect((await f.post(list)).headers.get('mcp-session-id')).toBeNull();
  expect((await f.post(list, { 'mcp-protocol-version': 'invalid' })).status).toBe(400);
  expect((await f.post('x'.repeat(2 * 1024 * 1024))).status).toBe(413);
  expect((await f.post(list, { 'content-type': 'text/plain' })).status).toBe(400);
  for (const method of ['GET', 'DELETE']) expect((await fetch(f.base + '/mcp', { method, headers: { authorization: `Bearer ${f.agents.a.token}` } })).status).toBe(405);
});

it('keeps MCP disabled unless explicitly enabled', async () => {
  const f = await fixture(false);
  expect((await f.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(404);
});

it('aborts disconnected searches and hides unexpected internal errors', async () => {
  const f = await fixture(); const a = await f.connect('a');
  let observed: AbortSignal | undefined;
  const search = vi.spyOn(f.service.index, 'search').mockImplementation(async (_agent, _input, signal) => {
    observed = signal;
    return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('internal-private-path')), { once: true }));
  });
  const request = a.callTool({ name: 'memory_search', arguments: { query: 'orchard' } });
  const rejected = expect(request).rejects.toThrow();
  await vi.waitFor(() => expect(observed).toBeDefined());
  await a.close();
  await rejected;
  await vi.waitFor(() => expect(observed!.aborted).toBe(true));
  search.mockRejectedValue(new Error('internal-private-path'));
  const result = await (await f.connect('a')).callTool({ name: 'memory_search', arguments: { query: 'orchard' } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('internal-private-path');
  search.mockRestore();
});


it('rejects bearer-only Carlos MCP operations while retaining ordinary self access', async () => {
  const f = await fixture();
  const a = await f.connect('a');
  expect((await a.callTool({ name: 'memory_context', arguments: { agent: 'carlos' } })).isError).toBe(true);
  expect((await a.callTool({ name: 'memory_get', arguments: { agent: 'carlos', path: 'MEMORY.md' } })).isError).toBe(true);
  expect((await a.callTool({ name: 'memory_search', arguments: { query: 'private', agents: ['carlos'] } })).isError).toBe(true);
  expect((await a.callTool({ name: 'memory_write', arguments: { operation: 'create', agent: 'carlos', content: 'private', request_id: 'bearer-carlos-write' } })).isError).toBe(true);
  expect((await a.callTool({ name: 'memory_delete', arguments: { agent: 'carlos', path: 'MEMORY.md', expected_revision: 'deadbeef', request_id: 'bearer-carlos-delete' } })).isError).toBe(true);
  expect((await a.callTool({ name: 'memory_dream', arguments: { agent: 'carlos', request_id: 'bearer-carlos-dream' } })).isError).toBe(true);
  expect((await call(a, 'memory_search', { query: 'private', agents: 'all' })).matches).toHaveLength(0);
  expect((await call(a, 'memory_context')).agent_id).toBe('a');
});
