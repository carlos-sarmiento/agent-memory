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
import { DASHBOARD_ORIGIN, OPERATOR_SUBJECT, call, gatewayIdentity, operatorHeaders, rawStatus, type HeaderValues } from './support/gateway.js';

describe('shared memory dashboard', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function fixture(identity: BrowserIdentityConfig | null = gatewayIdentity(), carlosDreaming = false) {
    const root = await mkdtemp(join(tmpdir(), 'memory-dashboard-'));
    const store = await MarkdownStore.open(join(root, 'repo'));
    const notes = new NoteRepository(store);
    const index = await SearchIndex.open(notes, ['nova'], join(root, 'cache'));
    const jobs = new AdminJobs(store);
    const token = randomBytes(32).toString('base64url');
    await notes.write('nova', { operation: 'create', path: 'MEMORY.md', content: '- Remembers the orchard.\n' }, 'dashboard-fixture');
    await notes.write('carlos', { operation: 'create', path: 'MEMORY.md', content: '- A private Carlos fact.\n' }, 'dashboard-fixture');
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
        agents: () => visibleAgents, identity: identity ?? undefined, carlosDreaming, notes, store, jobs, ready: () => true,
        status: () => ({ ready: true, index: { ready: true }, dreaming: { nova: { enabled: true } }, scheduler: { enabled: true }, snapshots: { enabled: true }, reconciliation: { last_error: 'agents/carlos/private.md', diagnostics: [{ path: 'agents/carlos/private.md', message: 'private' }, { path: 'agents/nova/MEMORY.md', message: 'public' }] } }),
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
  const post = (base: string, value: unknown, headers: HeaderValues = {}) => call(base, '/ui/api/actions', {
    method: 'POST', headers: { ...owner, 'content-type': 'application/json', origin: DASHBOARD_ORIGIN, ...headers }, body: typeof value === 'string' ? value : JSON.stringify(value),
  });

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
    expect(status).toMatchObject({ ready: true, agents: ['nova', 'carlos'], ingestion: { source: 'history-server', stores_conversations: false }, transcripts_url: null, viewer: { principal: `human:${OPERATOR_SUBJECT}`, name: null } });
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
    const name = 'Carlos Sarmiento Ñandú 漢字';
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

  it('shows Carlos to admitted operators and re-verifies identity on every request', async () => {
    const { base, visibleAgents } = await fixture();
    const notePath = Buffer.from('MEMORY.md').toString('base64url');
    const status = (await get(base, '/ui/api/status')).json() as { agents: string[]; reconciliation: { last_error: string | null; diagnostics: Array<{ path: string }> } };
    expect(status.agents).toEqual(['nova', 'carlos']);
    expect(status.reconciliation.diagnostics.map(value => value.path)).toContain('agents/carlos/private.md');
    visibleAgents.push('newagent');
    expect((await get(base, '/ui/api/status')).json().agents).toEqual(['nova', 'newagent', 'carlos']);
    expect((await get(base, '/ui/api/agents/carlos/notes')).json().notes.map((value: { path: string }) => value.path)).toEqual(['MEMORY.md']);
    expect((await get(base, '/ui/api/agents/carlos/notes/' + notePath)).json().content).toContain('A private Carlos fact');
    expect((await post(base, { operation: 'dream', agent: 'carlos' })).status).toBe(503);
    for (const path of ['/ui/api/agents/carlos/notes', '/ui/api/agents/carlos/notes/' + notePath, '/ui/api/agents/carlos/changes', '/ui/api/agents/carlos/dreams/12345678-1234-4234-8234-123456789abc', '/ui/api/jobs']) {
      expect((await get(base, path, {})).status, path).toBe(401); // No cached authorization from a previous request.
      expect((await get(base, path, operatorHeaders({ 'remote-groups': 'users' }))).status, path).toBe(403);
    }
    expect((await post(base, { operation: 'dream', agent: 'carlos' }, { 'remote-groups': '' })).status).toBe(403);
  });

  it('allows an admitted operator to run a configured Carlos dream', async () => {
    const { base, jobs } = await fixture(gatewayIdentity(), true);
    const response = await post(base, { operation: 'dream', agent: 'carlos' });
    expect(response.status).toBe(202); const { job_id } = response.json() as { job_id: string };
    await jobs.settled(); expect(jobs.get(job_id)).toMatchObject({ target: 'carlos', state: 'succeeded', result: { agent: 'carlos' }, requested_by: { principal: `human:${OPERATOR_SUBJECT}` } });
  });

  it('does not show another namespace dream as a Carlos operation', async () => {
    const { base, jobs } = await fixture();
    const carlos = await jobs.enqueue('dream', async () => ({ agent: 'carlos', state: 'succeeded' }), 'carlos');
    const legacyOri = await jobs.enqueue('dream', async () => ({ agent: 'nova', state: 'succeeded' }));
    const nova = await jobs.enqueue('dream', async () => ({ agent: 'nova', state: 'succeeded' }), 'nova');
    const global = await jobs.enqueue('snapshot', async () => ({ ready: true }));
    await jobs.settled();
    const list = async (agent: string) => { const response = await get(base, '/ui/api/jobs?agent=' + agent); expect(response.status, response.text).toBe(200); return (response.json() as { jobs: Array<{ id: string }> }).jobs.map(job => job.id); };
    expect(await list('carlos')).toEqual([global.job_id, carlos.job_id]);
    expect(await list('nova')).toEqual([global.job_id, nova.job_id, legacyOri.job_id]);
    expect((await get(base, '/ui/api/jobs?agent=unknown')).status).toBe(400);
    expect((await get(base, '/ui/api/jobs/' + carlos.job_id)).json().result).toEqual({ agent: 'carlos', state: 'succeeded' });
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
      for (const groups of [undefined, ['admins', 'admins'], ['admins', ''], 'admins,', ',admins', 'admins,,users', 'admins, users', 'admins,admins', 'admins,users,admins', 'bad group', 'admins;users', 'grüppe', 'a'.repeat(65), [...tooMany, 'admins'].join(',')]) {
        await expectStatus(base, operatorHeaders({ 'remote-groups': groups }), 401, 'authentication_required');
      }
    });

    it('requires exactly one human kind, configured issuer, subject and session', async () => {
      const { base } = await fixture();
      for (const overrides of [
        { 'remote-kind': undefined }, { 'remote-kind': 'agent' }, { 'remote-kind': 'service' }, { 'remote-kind': 'Human' }, { 'remote-kind': ['human', 'human'] },
        { 'remote-issuer': undefined }, { 'remote-issuer': 'https://evil.example.test' }, { 'remote-issuer': 'https://id.example.test/' }, { 'remote-issuer': ['https://id.example.test', 'https://id.example.test'] },
        { 'remote-user': undefined }, { 'remote-user': '' }, { 'remote-user': [OPERATOR_SUBJECT, OPERATOR_SUBJECT] },
        { 'remote-session': undefined }, { 'remote-session': '' }, { 'remote-session': ['a', 'b'] },
        { host: undefined }, { host: 'evil.example.test' }, { host: 'memory.example.test:8443' },
      ] satisfies HeaderValues[]) await expectStatus(base, operatorHeaders(overrides), 401, 'authentication_required');
      expect((await get(base, '/ui/api/status', operatorHeaders({ host: 'MEMORY.example.test' }))).status).toBe(200);
      const lines = Object.entries(operatorHeaders()).map(([name, value]) => `${name}: ${value}`);
      expect(await rawStatus(base, lines)).toBe(200);
      expect(await rawStatus(base, [...lines, 'host: memory.example.test'])).toBe(401);
      // The legacy OIDC forward-auth identity no longer authenticates anyone.
      await expectStatus(base, { host: 'memory.example.test', 'x-forwarded-user': 'operator@example.com' }, 401, 'authentication_required');
      await expectStatus(base, { host: 'memory.example.test', 'x-forwarded-user': `human:${OPERATOR_SUBJECT}`, 'remote-email': 'operator@example.com' }, 401, 'authentication_required');
    });

    it('ignores identity headers from any socket peer other than the trusted proxy', async () => {
      const { base } = await fixture(gatewayIdentity({ trustedProxyIps: ['192.0.2.1'] }));
      await expectStatus(base, operatorHeaders({ 'x-forwarded-for': '192.0.2.1', 'x-real-ip': '192.0.2.1', forwarded: 'for=192.0.2.1' }), 401, 'authentication_required');
      expect((await get(base, '/ui/api/agents/carlos/notes')).status).toBe(401);
      const mapped = await fixture(gatewayIdentity({ trustedProxyIps: ['::ffff:127.0.0.1'] }));
      expect((await get(mapped.base, '/ui/api/status')).status).toBe(200);
    });
  });
});
