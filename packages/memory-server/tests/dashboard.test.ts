import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownStore, NoteRepository, SearchIndex } from '@oripoto/memory-core';
import { AdminJobs } from '../src/admin.js';
import { createMemoryHttpServer } from '../src/http.js';
import { encodeDreamManifest, manifestPath, type DreamManifest } from '../src/dream-history.js';
import type { BrowserIdentityConfig } from '../src/browser-identity.js';
import { createCsrfTokens, type CsrfTokens } from '../src/csrf.js';
import { DASHBOARD_HOST, DASHBOARD_ORIGIN, OPERATOR_SUBJECT, call, gatewayIdentity, operatorHeaders, rawStatus, type HeaderValues } from './support/gateway.js';

describe('shared memory dashboard', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function fixture(identity: BrowserIdentityConfig | null = gatewayIdentity(), ownerDreaming = false, csrf?: CsrfTokens) {
    const root = await mkdtemp(join(tmpdir(), 'memory-dashboard-'));
    const store = await MarkdownStore.open(join(root, 'repo'));
    const notes = new NoteRepository(store);
    const index = await SearchIndex.open(notes, ['nova'], join(root, 'cache'));
    const jobs = new AdminJobs(store);
    const token = randomBytes(32).toString('base64url');
    await notes.write('nova', { operation: 'create', path: 'MEMORY.md', content: '- Remembers the orchard.\n' }, 'dashboard-fixture');
    await notes.write('owner', { operation: 'create', path: 'MEMORY.md', content: '- A private owner fact.\n' }, 'dashboard-fixture');
    const manifest: DreamManifest = {
      version: 1, run_id: '12345678-1234-4234-8234-123456789abc', agent: 'nova', trigger: 'scheduled', scheduled_at: '2026-09-15T08:00:00.000Z',
      started_at: '2026-09-15T08:00:00.000Z', completed_at: '2026-09-15T08:01:00.000Z', local_date: '2026-09-15', candidates: 1, applied: 1, degraded: 0,
      files: [{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: '- Old orchard.\n', after: '- Remembers the orchard.\n' }],
    };
    await store.mutate(() => ({ changes: new Map([[manifestPath(manifest), encodeDreamManifest(manifest)]]), result: undefined }));
    const visibleAgents = ['nova'];
    const server = createMemoryHttpServer({
      notes, index, agents: { nova: { token } }, ready: () => true,
      dashboard: {
        agents: () => visibleAgents, identity: identity ?? undefined, csrf, ownerDreaming, notes, store, jobs, ready: () => true,
        status: () => ({ ready: true, index: { ready: true }, dreaming: { nova: { enabled: true } }, scheduler: { enabled: true }, snapshots: { enabled: true }, reconciliation: { last_error: 'agents/owner/private.md', diagnostics: [{ path: 'agents/owner/private.md', message: 'private' }, { path: 'agents/nova/MEMORY.md', message: 'public' }] } }),
        reindex: async () => ({ indexed: true }), dream: async agent => ({ agent }), snapshot: async () => ({ snapshot: true }),
      },
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    cleanups.push(async () => { jobs.stop(); await jobs.settled(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await index.close(); await store.close(); await rm(root, { recursive: true, force: true }); });
    return { base, jobs, visibleAgents };
  }

  const owner = operatorHeaders();
  const get = (base: string, path: string, headers: HeaderValues = owner) => call(base, path, { headers });
  /** A fresh CSRF token for the identity in these headers, or undefined when the dashboard refuses to issue one. */
  const csrfToken = async (base: string, headers: HeaderValues = owner): Promise<string | undefined> => {
    const response = await get(base, '/ui/api/csrf', headers);
    return response.status === 200 ? (response.json() as { token: string }).token : undefined;
  };
  /** Like the UI: fetch a token for this identity, then write with it (an explicit x-csrf-token header overrides it). */
  const post = async (base: string, value: unknown, headers: HeaderValues = {}) => {
    const identity = { ...owner, ...headers };
    return call(base, '/ui/api/actions', {
      method: 'POST', headers: { ...identity, 'content-type': 'application/json', origin: DASHBOARD_ORIGIN, 'x-csrf-token': await csrfToken(base, identity), ...headers }, body: typeof value === 'string' ? value : JSON.stringify(value),
    });
  };

  it('serves the UI only to an admitted operator while preserving agent API authentication', async () => {
    const { base } = await fixture();
    const redirect = await get(base, '/ui');
    expect(redirect.status).toBe(308); expect(redirect.headers.location).toBe('/ui/');
    const shell = await get(base, '/ui/'); expect(shell.status).toBe(200);
    expect(shell.text).toContain('<title>Shared Memory</title>');
    expect(shell.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect((await get(base, '/ui/assets/dashboard.css')).headers['content-type']).toContain('text/css');
    expect((await get(base, '/ui/assets/dashboard.js')).headers['content-type']).toContain('text/javascript');
    for (const path of ['/ui', '/ui/', '/ui/assets/dashboard.js', '/ui/api/status']) {
      const anonymous = await get(base, path, {});
      expect(anonymous.status, path).toBe(401);
      expect(anonymous.json()).toEqual({ error: { code: 'authentication_required', message: expect.any(String), retryable: false } });
      expect(anonymous.headers['cache-control']).toBe('no-store');
    }
    expect((await fetch(base + '/v1/identity')).status).toBe(401);
    // A browser session never acts as an agent credential on the machine API.
    expect((await call(base, '/v1/identity', { headers: owner })).status).toBe(401);
  });

  it('reports service state and provides a bounded read-only memory browser', async () => {
    const { base } = await fixture();
    const status = (await get(base, '/ui/api/status')).json() as Record<string, unknown>;
    expect(status).toMatchObject({ ready: true, agents: ['nova', 'owner'], ingestion: { source: 'history-server', stores_conversations: false }, transcripts_url: null, viewer: { principal: `human:${OPERATOR_SUBJECT}`, name: null } });
    const listing = (await get(base, '/ui/api/agents/nova/notes')).json() as { notes: Array<{ path: string }> };
    expect(listing.notes.map(note => note.path)).toEqual(['MEMORY.md']);
    const encoded = Buffer.from('MEMORY.md').toString('base64url');
    const note = (await get(base, `/ui/api/agents/nova/notes/${encoded}`)).json() as { content: string };
    expect(note.content).toContain('Remembers the orchard');
    expect((await get(base, '/ui/api/agents/unknown/notes')).status).toBe(400);
    const changeResponse = await get(base, '/ui/api/agents/nova/changes/2026-09-15'); expect(changeResponse.status).toBe(200);
    const changes = changeResponse.json() as { runs: unknown[]; files: Array<{ before: string }> };
    expect(changes.runs).toHaveLength(1); expect(changes.files[0]!.before).toContain('Old orchard');
    const dream = (await get(base, '/ui/api/agents/nova/dreams/12345678-1234-4234-8234-123456789abc')).json() as { files: unknown[] };
    expect(dream.files).toHaveLength(1);
    expect((await get(base, '/ui/api/missing')).status).toBe(404);
    expect((await get(base, '/ui/api/agents/%ZZ/notes')).status).toBe(400);
  });

  it('queues only validated same-origin actions attributed to the human principal', async () => {
    const { base, jobs } = await fixture();
    const name = 'Ada Lovelace Ñandú 漢字';
    const named = { 'remote-name': encodeURIComponent(name), 'remote-email': 'unverified@example.test' };
    expect((await post(base, { operation: 'dream', agent: 'nova' }, named)).status).toBe(202);
    expect((await post(base, { operation: 'reindex' })).status).toBe(202);
    expect((await post(base, { operation: 'snapshot' })).status).toBe(202);
    expect((await post(base, { operation: 'import' })).status).toBe(400);
    expect((await post(base, { operation: 'dream', agent: 'unknown' })).status).toBe(400);
    expect((await post(base, { operation: 'reindex' }, { 'content-type': 'text/plain' })).status).toBe(400);
    expect((await post(base, 'x'.repeat(65537))).status).toBe(413);
    // Writes require the dashboard's exact origin and reject cross-site Fetch Metadata.
    expect((await post(base, { operation: 'reindex' }, { origin: undefined })).status).toBe(403);
    expect((await post(base, { operation: 'reindex' }, { origin: 'https://evil.example.test' })).status).toBe(403);
    expect((await post(base, { operation: 'reindex' }, { origin: 'http://memory.example.test' })).status).toBe(403);
    expect((await post(base, { operation: 'reindex' }, { origin: [DASHBOARD_ORIGIN, DASHBOARD_ORIGIN] })).status).toBe(403);
    expect((await post(base, { operation: 'reindex' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post(base, { operation: 'reindex' }, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await post(base, { operation: 'reindex' }, { 'sec-fetch-site': 'same-origin' })).status).toBe(202);
    expect((await call(base, '/ui/api/actions', { method: 'GET', headers: owner })).status).toBe(400);
    await jobs.settled();
    const result = (await get(base, '/ui/api/jobs')).json() as { jobs: Array<{ id: string; operation: string; target?: string; state: string; requested_by?: unknown }> };
    expect(result.jobs).toHaveLength(4); expect(result.jobs.every(job => job.state === 'succeeded')).toBe(true);
    const dream = result.jobs.find(job => job.operation === 'dream')!;
    // Audit identity is the subject principal; the decoded name is display-only and the unverified email is not recorded.
    expect(dream.requested_by).toEqual({ principal: `human:${OPERATOR_SUBJECT}`, name });
    expect(JSON.stringify(result.jobs)).not.toContain('unverified@example.test');
    expect(result.jobs.filter(job => job.operation !== 'dream').every(job => JSON.stringify(job.requested_by) === JSON.stringify({ principal: `human:${OPERATOR_SUBJECT}`, name: null }))).toBe(true);
    expect((await get(base, '/ui/api/jobs/' + result.jobs[0]!.id)).status).toBe(200);
    expect((await get(base, '/ui/api/status', operatorHeaders(named))).json().viewer).toEqual({ principal: `human:${OPERATOR_SUBJECT}`, name });
  });

  it('shows owner to admitted operators and re-verifies identity on every request', async () => {
    const { base, visibleAgents } = await fixture();
    const notePath = Buffer.from('MEMORY.md').toString('base64url');
    const status = (await get(base, '/ui/api/status')).json() as { agents: string[]; reconciliation: { last_error: string | null; diagnostics: Array<{ path: string }> } };
    expect(status.agents).toEqual(['nova', 'owner']);
    expect(status.reconciliation.diagnostics.map(value => value.path)).toContain('agents/owner/private.md');
    visibleAgents.push('newagent');
    expect((await get(base, '/ui/api/status')).json().agents).toEqual(['nova', 'newagent', 'owner']);
    expect((await get(base, '/ui/api/agents/owner/notes')).json().notes.map((value: { path: string }) => value.path)).toEqual(['MEMORY.md']);
    expect((await get(base, '/ui/api/agents/owner/notes/' + notePath)).json().content).toContain('A private owner fact');
    expect((await post(base, { operation: 'dream', agent: 'owner' })).status).toBe(503);
    for (const path of ['/ui/api/agents/owner/notes', '/ui/api/agents/owner/notes/' + notePath, '/ui/api/agents/owner/changes', '/ui/api/agents/owner/dreams/12345678-1234-4234-8234-123456789abc', '/ui/api/jobs']) {
      expect((await get(base, path, {})).status, path).toBe(401); // No cached authorization from a previous request.
      expect((await get(base, path, operatorHeaders({ 'remote-groups': 'users' }))).status, path).toBe(403);
    }
    expect((await post(base, { operation: 'dream', agent: 'owner' }, { 'remote-groups': '' })).status).toBe(403);
  });

  it('allows an admitted operator to run a configured owner dream', async () => {
    const { base, jobs } = await fixture(gatewayIdentity(), true);
    const response = await post(base, { operation: 'dream', agent: 'owner' });
    expect(response.status).toBe(202); const { job_id } = response.json() as { job_id: string };
    await jobs.settled(); expect(jobs.get(job_id)).toMatchObject({ target: 'owner', state: 'succeeded', result: { agent: 'owner' }, requested_by: { principal: `human:${OPERATOR_SUBJECT}` } });
  });

  it('does not show another namespace dream as an owner operation', async () => {
    const { base, jobs } = await fixture();
    const owner = await jobs.enqueue('dream', async () => ({ agent: 'owner', state: 'succeeded' }), 'owner');
    const legacyOri = await jobs.enqueue('dream', async () => ({ agent: 'nova', state: 'succeeded' }));
    const nova = await jobs.enqueue('dream', async () => ({ agent: 'nova', state: 'succeeded' }), 'nova');
    const global = await jobs.enqueue('snapshot', async () => ({ ready: true }));
    await jobs.settled();
    const list = async (agent: string) => { const response = await get(base, '/ui/api/jobs?agent=' + agent); expect(response.status, response.text).toBe(200); return (response.json() as { jobs: Array<{ id: string }> }).jobs.map(job => job.id); };
    expect(await list('owner')).toEqual([global.job_id, owner.job_id]);
    expect(await list('nova')).toEqual([global.job_id, nova.job_id, legacyOri.job_id]);
    expect((await get(base, '/ui/api/jobs?agent=unknown')).status).toBe(400);
    expect((await get(base, '/ui/api/jobs/' + owner.job_id)).json().result).toEqual({ agent: 'owner', state: 'succeeded' });
  });

  describe('forward-auth gateway admission', () => {
    const expectStatus = async (base: string, headers: HeaderValues, status: number, code: string) => {
      const response = await get(base, '/ui/api/status', headers);
      expect(response.status, JSON.stringify(headers)).toBe(status);
      expect(response.json().error.code).toBe(code);
    };

    it('admits a member of an allowed group and rejects a well-formed list without one', async () => {
      const { base } = await fixture(gatewayIdentity({ allowedGroups: ['admins', 'operators'] }));
      for (const groups of ['admins', 'operators', 'admins,superusers', 'zeta,operators']) expect((await get(base, '/ui/api/status', operatorHeaders({ 'remote-groups': groups }))).status, groups).toBe(200);
      for (const groups of ['users', 'superusers,users', '', 'Admins', 'admin']) await expectStatus(base, operatorHeaders({ 'remote-groups': groups }), 403, 'group_not_allowed');
    });

    it('admits nobody when allowed groups are empty or identity is not configured', async () => {
      const empty = await fixture(gatewayIdentity({ allowedGroups: [] }));
      await expectStatus(empty.base, owner, 403, 'group_not_allowed');
      const unconfigured = await fixture(null);
      await expectStatus(unconfigured.base, owner, 401, 'authentication_required');
      expect((await get(unconfigured.base, '/ui/', owner)).status).toBe(401);
    });

    it('rejects a missing, repeated or malformed groups header as unauthenticated', async () => {
      const { base } = await fixture();
      const tooMany = Array.from({ length: 32 }, (_, index) => `g${String(index).padStart(2, '0')}`);
      expect((await get(base, '/ui/api/status', operatorHeaders({ 'remote-groups': [...tooMany.slice(1), 'admins'].join(',') }))).status).toBe(200);
      // Entries are trimmed and repeats dropped.
      for (const groups of ['admins, users', ' admins ', 'admins,admins', 'admins,users,admins']) expect((await get(base, '/ui/api/status', operatorHeaders({ 'remote-groups': groups }))).status, groups).toBe(200);
      for (const groups of [undefined, ['admins', 'admins'], ['admins', ''], 'admins,', ',admins', 'admins,,users', 'bad group', 'admins;users', 'grüppe', 'a'.repeat(65), [...tooMany, 'admins'].join(',')]) {
        await expectStatus(base, operatorHeaders({ 'remote-groups': groups }), 401, 'authentication_required');
      }
    });

    it('requires exactly one well-formed user header', async () => {
      const { base } = await fixture();
      for (const overrides of [
        { 'remote-user': undefined }, { 'remote-user': '' }, { 'remote-user': [OPERATOR_SUBJECT, OPERATOR_SUBJECT] },
        { 'remote-user': 'two words' }, { 'remote-user': 'a'.repeat(257) },
      ] satisfies HeaderValues[]) await expectStatus(base, operatorHeaders(overrides), 401, 'authentication_required');
      const lines = Object.entries(operatorHeaders()).map(([name, value]) => `${name}: ${value}`);
      expect(await rawStatus(base, lines)).toBe(200);
      // Other identity header conventions authenticate nobody unless configured.
      await expectStatus(base, { host: 'memory.example.test', 'x-forwarded-user': 'operator@example.com', 'x-forwarded-groups': 'admins' }, 401, 'authentication_required');
      await expectStatus(base, { host: 'memory.example.test', 'remote-email': 'operator@example.com', 'remote-groups': 'admins' }, 401, 'authentication_required');
    });

    it('reads the configured header names and group separator', async () => {
      const { base } = await fixture(gatewayIdentity({ headers: { user: 'X-Forwarded-User', groups: 'X-Forwarded-Groups', name: 'none', email: 'none', group_separator: '|' } }));
      const headers = { host: DASHBOARD_HOST, 'x-forwarded-user': 'ada', 'x-forwarded-groups': 'users|admins', 'remote-name': 'Ignored' };
      const status = await get(base, '/ui/api/status', headers);
      expect(status.status).toBe(200);
      expect(status.json().viewer).toEqual({ principal: 'human:ada', name: null });
      // The default names mean nothing once others are configured.
      await expectStatus(base, operatorHeaders(), 401, 'authentication_required');
      await expectStatus(base, { ...headers, 'x-forwarded-groups': 'users,admins' }, 401, 'authentication_required');
    });

    it('admits a verified operator behind the proxy whatever the Host header says', async () => {
      const { base } = await fixture();
      // The reverse proxy already routed on Host, so the exact proxy peer is the whole trust boundary: aliases,
      // internal names, ports and odd casing all stay admitted.
      for (const host of [DASHBOARD_HOST, 'MEMORY.example.test', 'memory.example.test:8443', 'evil.example.test', 'memory.internal.example.com', '127.0.0.1:8080']) {
        expect((await get(base, '/ui/api/status', operatorHeaders({ host }))).status, host).toBe(200);
      }
      // Node's own client supplies a Host when the caller omits one, so this case carries the socket address
      // (127.0.0.1:<port>) rather than a genuinely absent header; it is admitted like any other value.
      expect((await get(base, '/ui/api/status', operatorHeaders({ host: undefined }))).status).toBe(200);
      // A genuinely absent Host header, which no HTTP client can produce, sent over a raw socket instead. Over
      // HTTP/1.0 it is admitted: nothing in the service looks at Host at all. Over HTTP/1.1 the Node HTTP parser
      // rejects the request as malformed (RFC 7230 requires Host in HTTP/1.1) before any check of ours runs,
      // so that 400 is protocol conformance and not a Host comparison by the service.
      const noHost = Object.entries(operatorHeaders()).map(([name, value]) => `${name}: ${value}`).filter(line => !line.toLowerCase().startsWith('host:'));
      expect(await rawStatus(base, noHost, '/ui/api/status', 'HTTP/1.0')).toBe(200);
      expect(await rawStatus(base, noHost, '/ui/api/status', 'HTTP/1.1')).toBe(400);
      const lines = Object.entries(operatorHeaders()).map(([name, value]) => `${name}: ${value}`);
      expect(await rawStatus(base, [...lines, 'host: memory.example.test'])).toBe(200); // repeated Host no longer breaks identity
      expect(await rawStatus(base, [...lines.filter(line => !line.toLowerCase().startsWith('host:')), 'host: first.example.test', 'host: second.example.test'])).toBe(200);
      // The one redirect this listener issues stays relative, so an alias Host can never be baked into a
      // Location header that a browser would then be sent to.
      const redirected = await get(base, '/ui', operatorHeaders({ host: 'evil.example.test' }));
      expect(redirected.status).toBe(308);
      expect(redirected.headers.location).toBe('/ui/');
      // Host never authenticates either: with the correct Host an untrusted peer is still refused.
      const untrusted = await fixture(gatewayIdentity({ trustedProxyIps: ['192.0.2.1'] }));
      await expectStatus(untrusted.base, operatorHeaders({ host: DASHBOARD_HOST }), 401, 'authentication_required');
    });

    it('treats the real socket peer as the client address and never a forwarded one', async () => {
      // This listener runs plain node:http with no ProxyFix/RealIP/trust-proxy rewriting, so the forwarded
      // client-address headers are opaque payload: they can neither grant access nor take it away.
      const trusted = await fixture();
      for (const forwarded of [
        { 'x-forwarded-for': '203.0.113.9' },
        { 'x-forwarded-for': '203.0.113.9, 198.51.100.7' },
        { 'x-real-ip': '203.0.113.9' },
        { forwarded: 'for=203.0.113.9;by=127.0.0.1' },
        { 'x-client-ip': '203.0.113.9', 'x-forwarded': 'for=203.0.113.9', 'forwarded-for': '203.0.113.9' },
      ]) expect((await get(trusted.base, '/ui/api/status', operatorHeaders(forwarded))).status, JSON.stringify(forwarded)).toBe(200);
      // With the Host rule gone the peer check is the whole boundary, so forging the trusted proxy address in a
      // forwarded header must not turn an untrusted peer into the proxy.
      const spoofed = await fixture(gatewayIdentity({ trustedProxyIps: ['192.0.2.1'] }));
      for (const forwarded of [
        { 'x-forwarded-for': '192.0.2.1' },
        { 'x-real-ip': '192.0.2.1' },
        { forwarded: 'for=192.0.2.1' },
        { 'x-forwarded-for': '127.0.0.1' },
      ]) await expectStatus(spoofed.base, operatorHeaders(forwarded), 401, 'authentication_required');
    });

    it('ignores identity headers from any socket peer other than the trusted proxy', async () => {
      const { base } = await fixture(gatewayIdentity({ trustedProxyIps: ['192.0.2.1'] }));
      await expectStatus(base, operatorHeaders({ 'x-forwarded-for': '192.0.2.1', 'x-real-ip': '192.0.2.1', forwarded: 'for=192.0.2.1' }), 401, 'authentication_required');
      expect((await get(base, '/ui/api/agents/owner/notes')).status).toBe(401);
      const mapped = await fixture(gatewayIdentity({ trustedProxyIps: ['::ffff:127.0.0.1'] }));
      expect((await get(mapped.base, '/ui/api/status')).status).toBe(200);
    });
  });
  describe('origin- and user-bound CSRF tokens', () => {
    const otherSubject = operatorHeaders({ 'remote-user': '11111111-2222-4333-8444-555555555555' });
    const binding = { origin: DASHBOARD_ORIGIN, subject: OPERATOR_SUBJECT };
    const write = (base: string, token: string | string[] | undefined, headers: HeaderValues = owner) => call(base, '/ui/api/actions', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', origin: DASHBOARD_ORIGIN, 'x-csrf-token': token }, body: JSON.stringify({ operation: 'snapshot' }),
    });
    const expectRejected = async (response: Awaited<ReturnType<typeof write>>, code = 'csrf_token_invalid') => {
      expect(response.status, response.text).toBe(403);
      expect(response.json().error.code).toBe(code);
      expect(response.headers['cache-control']).toBe('no-store');
    };

    it('issues a no-store token that authorizes a write only for the user it was issued to', async () => {
      let clock = Date.parse('2026-11-09T12:00:00Z');
      const key = Buffer.alloc(32, 7);
      const { base, jobs } = await fixture(gatewayIdentity(), false, createCsrfTokens({ key, now: () => clock }));
      const issued = await get(base, '/ui/api/csrf');
      expect(issued.status).toBe(200);
      expect(issued.headers['cache-control']).toBe('no-store');
      const { token, expires_at } = issued.json() as { token: string; expires_at: string };
      expect(token).toMatch(/^v2\.\d+\.[A-Za-z0-9_-]{43}$/);
      expect(expires_at).toBe('2026-11-09T13:00:00.000Z');
      expect((await get(base, '/ui/api/csrf', {})).status).toBe(401);
      expect((await get(base, '/ui/api/csrf', operatorHeaders({ 'remote-groups': 'users' }))).status).toBe(403);

      const [, expiry, mac] = token.split('.') as [string, string, string];
      const flipped = mac.slice(0, -2) + (mac.at(-2) === 'A' ? 'B' : 'A') + mac.at(-1);
      const rejected: Array<[string | string[] | undefined, HeaderValues]> = [
        [undefined, owner], ['', owner], ['not-a-token', owner], [[token, token], owner],
        [`v2.${expiry}.${flipped}`, owner], [`v2.${Number(expiry) + 3600}.${mac}`, owner], [`v1.${expiry}.${mac}`, owner], [`v2.${expiry}.${mac}=`, owner],
        [token, otherSubject],
        // Same key, but bound to another origin or user.
        [createCsrfTokens({ key, now: () => clock }).issue({ ...binding, origin: 'https://evil.example.test' }).token, owner],
        [createCsrfTokens({ key, now: () => clock }).issue({ ...binding, subject: 'someone-else' }).token, owner],
        // A different key, as after a restart.
        [createCsrfTokens({ now: () => clock }).issue(binding).token, owner],
      ];
      for (const [candidate, headers] of rejected) await expectRejected(await write(base, candidate, headers));
      expect(jobs.list(100)).toHaveLength(0); // No rejected write changed state.

      // Another user gets their own token, which works for them and not for the first user.
      const second = (await csrfToken(base, otherSubject))!;
      await expectRejected(await write(base, second, owner));
      expect((await write(base, second, otherSubject)).status).toBe(202);
      expect((await write(base, token, owner)).status).toBe(202);
      await jobs.settled(); expect(jobs.list(100)).toHaveLength(2);

      clock += 60 * 60 * 1000; // Expired at the one-hour boundary.
      await expectRejected(await write(base, token, owner));
      expect(jobs.list(100)).toHaveLength(2);
    });

    it('rejects a token issued before a restart', async () => {
      const before = await fixture();
      const token = (await csrfToken(before.base))!;
      expect((await write(before.base, token)).status).toBe(202);
      const after = await fixture(); // A new dashboard instance generates a new in-memory key.
      await expectRejected(await write(after.base, token));
      expect(after.jobs.list(100)).toHaveLength(0);
      expect((await write(after.base, (await csrfToken(after.base))!)).status).toBe(202);
    });

    it('rejects cross-site Fetch Metadata and keeps browser API responses out of caches', async () => {
      const { base, jobs } = await fixture();
      const token = (await csrfToken(base))!;
      for (const site of ['cross-site', 'same-site']) {
        await expectRejected(await write(base, token, { ...owner, 'sec-fetch-site': site }), 'forbidden');
        const read = await get(base, '/ui/api/csrf', { ...owner, 'sec-fetch-site': site });
        expect(read.status).toBe(403); expect(read.headers['cache-control']).toBe('no-store');
        expect((await get(base, '/ui/api/status', { ...owner, 'sec-fetch-site': site })).status).toBe(403);
      }
      // A cross-site navigation may still open the shell; its API calls are same-origin.
      expect((await get(base, '/ui/', { ...owner, 'sec-fetch-site': 'cross-site' })).status).toBe(200);
      for (const site of ['same-origin', 'none']) expect((await get(base, '/ui/api/status', { ...owner, 'sec-fetch-site': site })).status).toBe(200);
      expect(jobs.list(100)).toHaveLength(0);
      for (const path of ['/ui/api/status', '/ui/api/csrf', '/ui/api/jobs', '/ui/api/agents/nova/notes', '/ui/api/agents/unknown/notes', '/ui/api/missing']) {
        expect((await get(base, path)).headers['cache-control'], path).toBe('no-store');
        expect((await get(base, path, {})).headers['cache-control'], path).toBe('no-store');
      }
      expect((await write(base, token)).headers['cache-control']).toBe('no-store');
    });
  });
});
