import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { startService } from '../src/service.js';
import { serviceConfigSchema } from '../src/config.js';
import { call as httpCall } from './support/gateway.js';
import { ResourceConfig, type Transport } from '@oripoto/nebartva-resource';

// The package's default transport is HTTPS only and trusts only its pinned
// roots, so the loopback (plain HTTP) test authority is reached through an
// injected transport that, like the default, follows no redirects.
const loopbackTransport: Transport = async ({ method, url, headers, body, signal }) => {
  const response = await fetch(url, { method, headers, body, signal, redirect: 'manual' });
  return { status: response.status, body: response.body };
};

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
// Synthetic compact claims are read only by the controlled test authority,
// which (like Nebartva) returns the verified principal; the service never decodes them.
const compact = (value: unknown) => `e30.${Buffer.from(JSON.stringify(value)).toString('base64url')}.c2ln`;
const proof = (agent = 'a', audience = 'agent-memory') => compact({ version: 'nebartva.request-attestation.v1', aud: audience, assertion: compact({ version: 'nebartva.local-session.v1', aud: 'nebartva-local-signer', agent_id: agent }) });
async function fixture(agents: Record<string, { timezone: string }> = { a: { timezone: 'UTC' }, b: { timezone: 'UTC' } }) {
  let decision: unknown = { version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'test-grant', scope: 'agent', expires_at: null, retry: false };
  // The test authority verifies its synthetic proof: a malformed proof or another audience is refused.
  const claimed = (attestation: string): string | undefined => {
    try {
      const outer = JSON.parse(Buffer.from(attestation.split('.')[1]!, 'base64url').toString());
      const inner = JSON.parse(Buffer.from(String(outer.assertion).split('.')[1]!, 'base64url').toString());
      // Same agent-id grammar the package accepts, including issuer prefixes such as `gateway.x` and service identities `service.scheduler`.
      return outer.aud === 'agent-memory' && /^(?:[a-z0-9][a-z0-9_-]{0,63}|[a-z0-9][a-z0-9_-]{0,62}\.[a-z0-9-]{1,64})$/.test(inner.agent_id) ? inner.agent_id : undefined;
    } catch { return undefined; }
  };
  const observed: any[] = [];
  // Like Nebartva, one attestation binding gets one capability decision; asking again for another capability is a replay conflict.
  const decided = new Map<string, string>();
  const authority = createServer((request, response) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    observed.push({ headers: request.headers, body });
    response.setHeader('Content-Type', 'application/json');
    if (body.capability) {
      const binding = JSON.stringify([body.request_attestation, body.observed_request]);
      const previous = decided.get(binding); decided.set(binding, body.capability.type);
      if (previous !== undefined && previous !== body.capability.type) { response.end(JSON.stringify({ version: 'nebartva.request-authorization.v1', allowed: false, reason: 'replay_conflict', expires_at: null, retry: false })); return; }
    }
    const agent = claimed(body.request_attestation);
    if (agent === undefined) {
      response.end(JSON.stringify(body.capability
        ? { version: 'nebartva.request-authorization.v1', allowed: false, reason: 'attestation_invalid', expires_at: null, retry: false }
        : { version: 'nebartva.request-authentication.v1', authenticated: false, reason: 'attestation_invalid', retry: false }));
      return;
    }
    const answer = { ...(typeof decision === 'function' ? (decision as (body: any) => any)(body) : decision as any) };
    // An allow or authentication carries the verified principal (include_principal); null omits it.
    const principal = { agent_id: answer.agent_id ?? agent, runtime_id: 'agent-runtime-test', session_fingerprint: 'test-session' };
    if (answer.principal === null) delete answer.principal;
    else if (answer.allowed === true || answer.authenticated === true) answer.principal ??= principal;
    response.end(JSON.stringify(answer));
  })(); });
  await new Promise<void>(resolve => authority.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => { authority.closeAllConnections(); authority.close(() => resolve()); }));
  const root = await mkdtemp(join(tmpdir(), 'memory-nebartva-')); cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = serviceConfigSchema.parse({ repository_root: join(root, 'repo'), cache_root: join(root, 'cache'),
    agents, admin: { token_file: '/unused' }, dreaming: { enabled: false }, git: { enabled: false }, mcp: { enabled: true },
    nebartva: { authority_url: 'https://authority.example', service_id: 'agent-memory', service_token_file: '/unused', validation_token_file: '/unused' },
  });
  config.bind.host = '127.0.0.1'; config.bind.port = 0; config.admin.port = 0;
  const serviceToken = randomBytes(32).toString('hex'), validationToken = randomBytes(32).toString('hex');
  // The loopback test authority is plain HTTP, which loadConfig refuses, so build the validated config directly.
  const nebartva = new ResourceConfig({ authorityUrl: `http://127.0.0.1:${(authority.address() as { port: number }).port}`, serviceId: 'agent-memory', serviceToken, validationToken, timeoutMs: 5000 });
  const service = await startService({ config, agents, adminToken: randomBytes(32).toString('hex'), nebartva, nebartvaTransport: loopbackTransport });
  cleanups.push(() => service.close());
  const base = `http://127.0.0.1:${(service.http.address() as { port: number }).port}`;
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'nebartva-request': proof(), 'content-type': 'application/json', 'idempotency-key': 'test-operation', accept: 'application/json, text/event-stream', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { base, request, observed, serviceToken, validationToken, decision: (value: unknown) => { decision = value; }, stopAuthority: () => new Promise<void>(resolve => { authority.closeAllConnections(); authority.close(() => resolve()); }) };
}
it('binds exact REST bytes and routes only the authorized agent; ignores bearer identity', async () => {
  const f = await fixture(); const body = { operation: 'create', content: 'Nebartva note', tags: ['test'] };
  const result = await f.request('/v1/write', body, { authorization: 'Bearer unrelated' }); expect(result.status).toBe(200);
  const note = await result.json(); expect(note.agent_id).toBe('a');
  expect(f.observed[0].headers.authorization).toBe(`Bearer ${f.serviceToken}`);
  expect(f.observed[0].body).toMatchObject({ version: 'nebartva.request-authorization.v1', capability: { type: 'memory.access', payload: { resource: 'memory' }, scope: 'session' }, include_principal: true, observed_request: { method: 'POST', path_query: '/v1/write', body_sha256: createHash('sha256').update(JSON.stringify(body)).digest('base64url'), idempotency_key: 'test-operation' } });
  expect(f.observed[0].body).not.toHaveProperty('allow_agent_fallback');
  expect((await (await f.request('/v1/write', body)).json()).id).toBe(note.id);
  expect((await f.request('/v1/identity', undefined, { 'nebartva-request': proof('b') })).status).toBe(200);
  const foreign = await (await f.request('/v1/get', { path: note.path, agent: 'a' }, { 'nebartva-request': proof('b') })).json(); expect(foreign.text).toContain('Nebartva note');
});
it('requires fresh online decisions and fails closed on denial, malformed responses and outage', async () => {
  const f = await fixture(); expect((await f.request('/v1/identity')).status).toBe(200);
  f.decision({ version: 'nebartva.request-authorization.v1', allowed: false, reason: 'no_grant', expires_at: null, retry: false });
  expect((await f.request('/v1/identity')).status).toBe(403);
  f.decision({ allowed: true }); expect((await f.request('/v1/identity')).status).toBe(503);
  // Allows the authority could not legitimately send fail closed as an outage.
  for (const change of [{expires_at:1},{grant_id:''},{grant_id:undefined},{reason:'granted'},{expires_at:'never'},{version:'wrong'},{scope:'global'},{scope:undefined},{principal:null},{principal:{agent_id:'a',runtime_id:'agent-runtime-test'}}]) {
    f.decision({version:'nebartva.request-authorization.v1',allowed:true,grant_id:'test-grant',scope:'agent',expires_at:null,retry:false,...change});
    expect((await f.request('/v1/identity')).status).toBe(503);
  }
  // A denial that also carries a principal is malformed.
  f.decision({ version: 'nebartva.request-authorization.v1', allowed: false, reason: 'no_grant', expires_at: null, retry: false, principal: { agent_id: 'a', runtime_id: 'agent-runtime-test', session_fingerprint: 'x' } });
  expect((await f.request('/v1/identity')).status).toBe(503);
  await f.stopAuthority(); expect((await f.request('/v1/identity')).status).toBe(503);
});
it('answers an exact replay as an authentication failure, not an outage', async () => {
  // nebartva-resource 1.3.0: a replayed allow (retry: true) or a replayed
  // authentication (reason replay_detected) is 401 replay_detected; only a
  // freshly signed request can succeed, so it must not look retryable (503).
  const f = await fixture();
  f.decision({ version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'test-grant', scope: 'agent', expires_at: null, retry: true });
  const replayed = await f.request('/v1/identity');
  expect(replayed.status).toBe(401);
  expect((await replayed.json()).error.code).toBe('authentication');
  f.decision({ version: 'nebartva.request-authentication.v1', authenticated: false, reason: 'replay_detected', retry: false });
  expect((await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
  expect(f.observed.at(-1).body.version).toBe('nebartva.request-authentication.v1');
});
it('refuses a Nebartva service identity on the MCP paths (nebartva-resource 1.4.0)', async () => {
  // MCP is for agents: the package refuses a service.<service_id> principal on /mcp
  // with 403 service_identity_http_only, on discovery (authentication) and on a
  // tool call (authorization) alike, before any grant policy.
  const f = await fixture();
  const future = Math.floor(Date.now() / 1000) + 300;
  f.decision((body: any) => body.version === 'nebartva.request-authentication.v1'
    ? { version: 'nebartva.request-authentication.v1', authenticated: true, agent_id: 'service.scheduler', expires_at: future, retry: false }
    : { version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'test-grant', scope: 'agent', expires_at: null, retry: false });
  for (const path of ['/mcp', '/mcp/']) {
    // Discovery asks request-authenticate; a tool call asks request-authorize.
    for (const body of [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_identity' } }]) {
      const refused = await f.request(path, body, { 'nebartva-request': proof('service.scheduler') });
      expect(refused.status, path).toBe(403);
      expect((await refused.json()).error).toMatchObject({ code: 'forbidden', message: 'MCP requires an agent identity; a Nebartva service identity cannot use it', retryable: false });
    }
  }
  // The rule is scoped to the MCP paths: the same identity on the HTTP API is
  // refused by the memory namespace rule instead, never as a service identity.
  const api = await f.request('/v1/identity', undefined, { 'nebartva-request': proof('service.scheduler') });
  expect(api.status).toBe(401);
  expect((await api.json()).error.code).toBe('authentication');
  // An ordinary agent identity is unaffected: discovery on /mcp still authenticates.
  f.decision({ version: 'nebartva.request-authentication.v1', authenticated: true, agent_id: 'a', expires_at: future, retry: false });
  expect((await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(200);
});

it('asks both capabilities at session scope without the retired fallback flag and honors whichever grant Nebartva applies', async () => {
  const f = await fixture({ a: { timezone: 'UTC' }, carlos: { timezone: 'UTC' } });
  const future = Math.floor(Date.now() / 1000) + 300;
  const allows = [
    { scope: 'agent', expires_at: null },
    { scope: 'agent', expires_at: future },
    { scope: 'session', expires_at: future },
    { scope: 'session', expires_at: null, covered_by: 'agent', standing: true, overridden: false },
  ];
  for (const [index, change] of allows.entries()) {
    f.decision({ version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'test-grant', retry: false, ...change });
    const own = await f.request('/v1/identity', undefined, { 'idempotency-key': `own-${index}` });
    expect(own.status).toBe(200);
    expect(f.observed.at(-1).body.capability).toEqual({ type: 'memory.access', payload: { resource: 'memory' }, scope: 'session' });
    const carlos = await f.request('/v1/context?agent=carlos', undefined, { 'idempotency-key': `carlos-${index}` });
    expect(carlos.status).toBe(200);
    expect(f.observed.at(-1).body.capability).toEqual({ type: 'memory.carlos', payload: { resource: 'carlos' }, scope: 'session' });
  }
});
it('rejects missing, duplicate, wrong audience and malformed identities without bearer fallback', async () => {
  const f = await fixture();
  expect((await fetch(f.base + '/v1/identity', { headers: { authorization: 'Bearer unused' } })).status).toBe(401);
  expect(f.observed).toHaveLength(0);
  // The authority refuses proofs it cannot verify; the service never reads them.
  expect((await f.request('/v1/identity', undefined, { 'nebartva-request': proof('../invalid') })).status).toBe(403);
  expect((await f.request('/v1/identity', undefined, { 'nebartva-request': proof('a', 'another-service') })).status).toBe(403);
  const discovery = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  expect((await f.request('/mcp', discovery, { 'nebartva-request': proof('a', 'another-service') })).status).toBe(401);
  const before = f.observed.length;
  expect((await f.request('/v1/identity', undefined, { 'nebartva-request': '' })).status).toBe(401);
  expect(f.observed).toHaveLength(before);
});
it('takes the namespace only from the verified principal, including relayed and issuer identities', async () => {
  const f = await fixture({});
  // The attestation claims agent a, but the authority's verified principal is the relay's original agent.
  f.decision({ version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'test-grant', scope: 'agent', expires_at: null, retry: false, principal: { agent_id: 'echo', runtime_id: 'runtime-echo', session_fingerprint: 'relayed', relay_id: 'mcp-gateway' } });
  expect(await (await f.request('/v1/identity')).json()).toEqual({ agent_id: 'echo', api_version: 1 });
  // An issuer principal is valid Nebartva but not a memory namespace: refused, never mapped.
  f.decision({ version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'test-grant', scope: 'agent', expires_at: null, retry: false, principal: { agent_id: 'gateway.claude-code', runtime_id: 'mcp-gateway', session_fingerprint: 'issued' } });
  const issued = await f.request('/v1/identity', undefined, { 'idempotency-key': 'issued' });
  expect(issued.status).toBe(401);
  expect((await issued.json()).error).toMatchObject({ code: 'authentication', message: 'Invalid memory agent identity' });
});
it('authenticates callbacks separately and canonicalizes only the documented grant', async () => {
  const f = await fixture(); const input = { agent_id: 'a', session_fingerprint: 'test', type: 'memory.access', payload: { resource: 'memory' }, requested: { scope: 'agent', standing: true } };
  expect((await f.request('/.well-known/nebartva/validate', input)).status).toBe(401);
  const headers = { authorization: `Bearer ${f.validationToken}` };
  expect(await (await f.request('/.well-known/nebartva/validate', input, headers)).json()).toMatchObject({ valid: true, canonical_type: 'memory.access' });
  expect(await (await f.request('/.well-known/nebartva/validate', { ...input, type: 'memory.carlos', payload: { resource: 'carlos' } }, headers)).json()).toMatchObject({ valid: true, canonical_type: 'memory.carlos', canonical_payload: { resource: 'carlos' } });
  expect(await (await f.request('/.well-known/nebartva/validate', { ...input, type: 'memory.carlos', payload: { resource: 'memory' } }, headers)).json()).toEqual({ valid: false, rejection_code: 'capability_invalid' });
  expect(await (await f.request('/.well-known/nebartva/validate', { ...input, requested: { scope: 'agent', standing: true, ttl_seconds: 0 } }, headers)).json()).toEqual({ valid: false, rejection_code: 'request_invalid' });
  expect(await (await f.request('/.well-known/nebartva/validate', { ...input, requested: { scope: 'session', standing: false, ttl_seconds: 600 } }, headers)).json()).toEqual({ valid: false, rejection_code: 'scope_unsupported' });
  const finite = await (await f.request('/.well-known/nebartva/validate', { ...input, requested: { scope: 'agent', standing: false, ttl_seconds: 3600 } }, headers)).json();
  expect(finite).toMatchObject({ valid: true, canonical_type: 'memory.access', requested_option: { scope: 'agent', standing: false, ttl_seconds: 3600 }, display: { title: 'Shared agent memory' } });
  // Finite grants stay available up to one year (maxTtlSeconds 31536000).
  const year = await (await f.request('/.well-known/nebartva/validate', { ...input, type: 'memory.carlos', payload: { resource: 'carlos' }, requested: { scope: 'agent', standing: false, ttl_seconds: 31_536_000 } }, headers)).json();
  expect(year).toMatchObject({ valid: true, canonical_type: 'memory.carlos', requested_option: { scope: 'agent', standing: false, ttl_seconds: 31_536_000 } });
  expect(f.observed).toHaveLength(0);
});
it('serves the validation callback only at the well-known path', async () => {
  const f = await fixture(); const input = { agent_id: 'a', session_fingerprint: 'test', type: 'memory.access', payload: { resource: 'memory' }, requested: { scope: 'agent', standing: true } };
  const headers = { authorization: `Bearer ${f.validationToken}` };
  const path = '/.well-known/nebartva/validate';
  expect((await f.request(path, input)).status).toBe(401);
  expect((await f.request(path, input, { authorization: `Bearer ${f.serviceToken}` })).status).toBe(401);
  expect(await (await f.request(path, input, headers)).json()).toMatchObject({ valid: true, canonical_type: 'memory.access' });
  expect(await (await f.request(path, { ...input, type: 'memory.carlos', payload: { resource: 'memory' } }, headers)).json()).toEqual({ valid: false, rejection_code: 'capability_invalid' });
  expect(f.observed).toHaveLength(0);
  // The retired /grants/validate path needs agent authentication like any other route.
  const legacy = await fetch(f.base + '/grants/validate', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input) });
  expect(legacy.status).toBe(401);
  expect(await legacy.text()).not.toContain('canonical_type');
  // An authorized agent request finds no route there either.
  const attested = await f.request('/grants/validate', input, headers);
  expect(attested.status).toBe(404);
  expect(await attested.text()).not.toContain('canonical_type');
});
it('acknowledges authenticated revocation pushes and rejects other methods and malformed bodies', async () => {
  const f = await fixture(); const path = '/.well-known/nebartva/revocations';
  const notice = { grant_id: 'test-grant', revoked_at: '2026-11-05T12:00:00Z', reason: 'revoked by owner' };
  const post = (body: string, headers: Record<string, string> = {}) => fetch(f.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  const headers = { authorization: `Bearer ${f.validationToken}` };
  const accepted = await post(JSON.stringify(notice), headers);
  expect(accepted.status).toBe(204); expect(await accepted.text()).toBe('');
  // Nebartva sends revoked_at as Unix seconds; it and reason are optional.
  expect((await post(JSON.stringify({ ...notice, revoked_at: 1793966400 }), headers)).status).toBe(204);
  expect((await post(JSON.stringify({ grant_id: 'test-grant', revoked_at: null, reason: null, extra: true }), headers)).status).toBe(204);
  expect((await post(JSON.stringify({ grant_id: 'test-grant' }), headers)).status).toBe(204);
  expect((await post(JSON.stringify(notice))).status).toBe(401);
  expect((await post(JSON.stringify(notice), { authorization: 'Bearer wrong' })).status).toBe(401);
  expect((await post(JSON.stringify(notice), { authorization: `Bearer ${f.serviceToken}`, 'nebartva-request': proof() })).status).toBe(401);
  expect((await post('{not json', headers)).status).toBe(400);
  for (const body of ['[]', '"test-grant"', 'null', JSON.stringify({ revoked_at: 1793966400 }), JSON.stringify({ ...notice, grant_id: '' }), JSON.stringify({ ...notice, grant_id: 7 })])
    expect((await post(body, headers)).status).toBe(400);
  expect((await post(JSON.stringify({ ...notice, reason: 'x'.repeat(16 * 1024) }), headers)).status).toBe(413);
  for (const callback of [path, '/.well-known/nebartva/validate']) for (const method of ['GET', 'PUT', 'DELETE']) {
    const response = await fetch(f.base + callback, { method, headers });
    expect(response.status).toBe(405); expect(response.headers.get('allow')).toBe('POST');
  }
  // Only the exact callback paths bypass agent authentication.
  for (const other of ['/.well-known/nebartva', '/.well-known/nebartva/other', '/.well-known/nebartva/revocations/']) {
    expect((await fetch(f.base + other, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' })).status).toBe(401);
  }
  expect(f.observed).toHaveLength(0);
});
it('binds complete MCP bodies and requires explicit write idempotency', async () => {
  const f = await fixture();
  const rpc = (args: unknown) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_write', arguments: args } });
  const missing = await (await f.request('/mcp', rpc({ operation: 'create', content: 'test' }))).json(); expect(missing.result.isError).toBe(true);
  const body = rpc({ operation: 'create', content: 'test', request_id: 'mcp-operation' });
  const first = await (await f.request('/mcp', body)).json(); const second = await (await f.request('/mcp', body)).json();
  expect(first.result.isError).not.toBe(true); expect(second.result.structuredContent.id).toBe(first.result.structuredContent.id);
  expect(f.observed.at(-1).body.observed_request.body_sha256).toBe(createHash('sha256').update(JSON.stringify(body)).digest('base64url'));
});
it('serves a signed MCP request on the bare /mcp path directly under an alias Host', async () => {
  // The bare path must be served by the protected handler on the FIRST response: a redirect would force the
  // client to sign a second Nebartva attestation, and a Host-derived one would leak the untrusted Host.
  const f = await fixture();
  // MCP discovery is authenticated, not authorized: the authority answers with an authentication decision.
  f.decision({ version: 'nebartva.request-authentication.v1', authenticated: true, agent_id: 'a', expires_at: Math.floor(Date.now() / 1000) + 60, retry: false });
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'signed-host-test', version: '1' } } };
  const response = await httpCall(f.base, '/mcp', {
    method: 'POST',
    headers: { 'nebartva-request': proof(), 'content-type': 'application/json', accept: 'application/json, text/event-stream', host: 'alias.example.test' },
    body: JSON.stringify(init),
  });
  expect(response.status).toBe(200);
  expect(response.status).toBeLessThan(300);
  expect(response.headers.location).toBeUndefined();
  expect(response.json().result.serverInfo.name).toBe('agent-memory');
  // Exactly one authority round trip: the single attestation covered the single dispatch.
  expect(f.observed.length).toBe(1);
  expect(f.observed[0].body.observed_request.path_query).toBe('/mcp');
});
it('rejects mixed bearer/Nebartva mode and non-HTTPS authority configuration', () => {
  const base = { repository_root: '/repo', cache_root: '/cache', agents: { a: { token_file: '/token' } }, admin: { token_file: '/admin' }, dreaming: { enabled: false } };
  const nebartva = { authority_url: 'https://authority.example', service_id: 'agent-memory', service_token_file: '/service', validation_token_file: '/callback' };
  expect(serviceConfigSchema.safeParse({ ...base, agents: { a: {} }, nebartva }).success).toBe(true);
  expect(serviceConfigSchema.safeParse({ ...base, nebartva }).success).toBe(false);
  expect(serviceConfigSchema.safeParse({ ...base, agents: { a: {} }, nebartva: { ...nebartva, authority_url: 'http://authority.example' } }).success).toBe(false);
  expect(serviceConfigSchema.safeParse({ ...base, agents: { a: {} }, nebartva: { ...nebartva, service_token: 's'.repeat(32) } }).success).toBe(false);
});

it('admits a new granted agent with no configured agents and supports its write, search, context and callback', async () => {
  const f = await fixture({});
  const headers = { 'nebartva-request': proof('new-agent') };
  expect((await f.request('/v1/context', undefined, headers)).status).toBe(200);
  const written = await f.request('/v1/write', { operation: 'create', content: 'Unregistered nebartva regression mango' }, headers);
  expect(written.status).toBe(200);
  const note = await written.json(); expect(note.agent_id).toBe('new-agent');
  const found = await f.request('/v1/search', { query: 'regression mango' }, { ...headers, 'idempotency-key': 'new-agent-search' });
  expect(found.status).toBe(200);
  expect(JSON.stringify(await found.json())).toContain('Unregistered nebartva regression mango');
  const callback = await f.request('/.well-known/nebartva/validate', { agent_id: 'new-agent', session_fingerprint: 'test', type: 'memory.access', payload: { resource: 'memory' }, requested: { scope: 'agent', standing: true } }, { authorization: `Bearer ${f.validationToken}` });
  expect((await callback.json()).valid).toBe(true);
  f.decision({ version: 'nebartva.request-authorization.v1', allowed: false, reason: 'no_grant', expires_at: null, retry: false });
  expect((await f.request('/v1/identity', undefined, headers)).status).toBe(403);
});

it('discovers schemas without a grant but rejects protected calls and unauthenticated discovery',async()=>{
  const f=await fixture();
  const identity={version:'nebartva.request-authentication.v1',authenticated:true,agent_id:'a',expires_at:Math.floor(Date.now()/1000)+60,retry:false};
  f.decision(identity);
  for(const method of ['initialize','server/discover','tools/list','skills/list','resources/list']){
    const result=await f.request('/mcp',{jsonrpc:'2.0',id:1,method,...(method==='initialize'?{params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}}:{})});
    expect(result.status).toBe(200);
    expect(f.observed.at(-1).body.version).toBe('nebartva.request-authentication.v1');
    expect(f.observed.at(-1).body).not.toHaveProperty('capability');
    // MCP 2026-07-28 clients fall back to initialize on a JSON-RPC error, so the unimplemented probe must not be an HTTP failure.
    if(method==='server/discover'){const rpc=await result.json();if(!('result' in rpc))expect(rpc.error.code).toBe(-32601);}
  }
  const skillRead=await f.request('/mcp',{jsonrpc:'2.0',id:4,method:'resources/read',params:{uri:'skill://agent-memory/SKILL.md'}});
  expect(skillRead.status).toBe(200);
  expect(f.observed.at(-1).body.version).toBe('nebartva.request-authentication.v1');
  expect((await skillRead.json()).result.contents[0].text).toContain('memory.access');
  f.decision({version:'nebartva.request-authorization.v1',allowed:false,reason:'no_matching_grant',expires_at:null,retry:false});
  expect((await f.request('/mcp',{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'memory_search',arguments:{query:'private'}}})).status).toBe(403);
  f.decision({...identity,authenticated:false});
  expect((await f.request('/mcp',{jsonrpc:'2.0',id:3,method:'tools/list'})).status).toBe(401);
});

it('enforces a live Carlos grant across REST, MCP and revocation', async () => {
  const f = await fixture({ a: { timezone: 'UTC' }, b: { timezone: 'UTC' }, carlos: { timezone: 'UTC' } });
  let granted = false;
  const allowed = { version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'test-grant', scope: 'agent', expires_at: null, retry: false };
  const denied = { version: 'nebartva.request-authorization.v1', allowed: false, reason: 'no_grant', expires_at: null, retry: false };
  f.decision((body: any) => body.capability?.type === 'memory.carlos' && !granted ? denied : allowed);
  const fact = { operation: 'create', agent: 'carlos', content: 'Carlos private mango fact.' };
  expect((await f.request('/v1/write', fact)).status).toBe(403);
  expect((await f.request('/v1/context?agent=carlos')).status).toBe(403);
  expect((await f.request('/v1/context', undefined, { 'nebartva-request': proof('carlos') })).status).toBe(403);
  expect((await f.request('/v1/identity', undefined, { 'nebartva-request': proof('carlos') })).status).toBe(403);
  expect((await f.request('/v1/sessions/session/flush', undefined, { 'nebartva-request': proof('carlos') })).status).toBe(403);
  expect((await f.request('/v1/sessions/flush', {}, { 'nebartva-request': proof('carlos') })).status).toBe(403);
  expect((await f.request('/v1/dream', { agent: 'carlos' })).status).toBe(403);
  granted = true;
  const created = await f.request('/v1/write', fact, { 'idempotency-key': 'create-carlos-fact' });
  expect(created.status).toBe(200);
  const note = await created.json(); expect(note.agent_id).toBe('carlos');
  const query = { path: note.path, agent: 'carlos' };
  expect((await f.request('/v1/get', query)).status).toBe(200);
  expect((await f.request('/v1/context?agent=carlos')).status).toBe(200);
  expect(f.observed.at(-1).body.capability).toEqual({ type: 'memory.carlos', payload: { resource: 'carlos' }, scope: 'session' });
  granted = false;
  expect((await f.request('/v1/get', query)).status).toBe(403);
  expect((await f.request('/v1/delete', { path: note.path, agent: 'carlos', expected_revision: note.revision })).status).toBe(403);
  const all = await f.request('/v1/search', { query: 'mango', agents: 'all' }, { 'idempotency-key': 'all-no-carlos' });
  expect(all.status).toBe(200);
  expect(JSON.stringify(await all.json())).not.toContain('Carlos private mango fact.');
  expect((await f.request('/v1/search', { query: 'mango', agents: ['carlos'] }, { 'idempotency-key': 'explicit-carlos' })).status).toBe(403);
  const rpc = { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'memory_get', arguments: query } };
  // A carlos call has one decision, made before MCP dispatch, so a missing grant is an HTTP refusal naming it.
  const refused = await f.request('/mcp', rpc);
  expect(refused.status).toBe(403);
  expect((await refused.json()).error.message).toBe('Nebartva memory.carlos grant required');
  granted = true;
  const result = await (await f.request('/mcp', rpc)).json();
  expect(result.result.isError).not.toBe(true);
  expect(JSON.stringify(result.result)).toContain('Carlos private mango fact.');
});

it('authorizes a carlos request once, with memory.carlos, even before the namespace exists', async () => {
  const f = await fixture();
  f.decision((body: any) => ({ version: 'nebartva.request-authorization.v1', allowed: true, grant_id: body.capability.type, scope: 'agent', expires_at: null, retry: false }));
  const before = f.observed.length;
  const search = await f.request('/v1/search', { query: 'shipping', agents: ['carlos'] }, { 'idempotency-key': 'empty-carlos-search' });
  expect(search.status).toBe(200);
  expect(f.observed.slice(before).map(o => o.body.capability?.type)).toEqual(['memory.carlos']);
  expect((await f.request('/v1/context?agent=carlos')).status).toBe(200);
  expect((await f.request('/v1/agents')).status).toBe(200);
  expect((await (await f.request('/v1/agents', undefined, { 'idempotency-key': 'agents-list' })).json()).agents).toContain('carlos');
  const created = await f.request('/v1/write', { operation: 'create', agent: 'carlos', content: 'Ships to the office.' }, { 'idempotency-key': 'first-carlos-fact' });
  expect(created.status).toBe(200);
  const rpc = { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'office', agents: ['carlos'] } } };
  const found = await (await f.request('/mcp', rpc, { 'idempotency-key': 'mcp-carlos-search' })).json();
  expect(found.result.isError).not.toBe(true);
  // Ordinary requests still ask only for memory.access.
  const own = f.observed.length; expect((await f.request('/v1/identity', undefined, { 'idempotency-key': 'own-identity' })).status).toBe(200);
  expect(f.observed.slice(own).map(o => o.body.capability?.type)).toEqual(['memory.access']);
});
