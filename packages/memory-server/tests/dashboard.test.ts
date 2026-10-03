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

describe('shared memory dashboard', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function fixture(carlosOperator?: { email: string; trustedProxyHost: string }, carlosDreaming = false) {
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
        agents: () => visibleAgents, carlosOperator, carlosDreaming, notes, store, jobs, ready: () => true,
        status: () => ({ ready: true, index: { ready: true }, dreaming: { nova: { enabled: true } }, scheduler: { enabled: true }, snapshots: { enabled: true }, reconciliation: { last_error: 'agents/carlos/private.md', diagnostics: [{ path: 'agents/carlos/private.md', message: 'private' }, { path: 'agents/nova/MEMORY.md', message: 'public' }] } }),
        reindex: async () => ({ indexed: true }), dream: async agent => ({ agent }), snapshot: async () => ({ snapshot: true }),
      },
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    cleanups.push(async () => { jobs.stop(); await jobs.settled(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await index.close(); await store.close(); await rm(root, { recursive: true, force: true }); });
    return { base, jobs, visibleAgents };
  }

  it('serves the UI before agent authentication while preserving agent API authentication', async () => {
    const { base } = await fixture();
    const redirect = await fetch(base + '/ui', { redirect: 'manual' });
    expect(redirect.status).toBe(308); expect(redirect.headers.get('location')).toBe('/ui/');
    const shell = await fetch(base + '/ui/'); expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('<title>Shared Memory</title>');
    expect(shell.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect((await fetch(base + '/ui/assets/dashboard.css')).headers.get('content-type')).toContain('text/css');
    expect((await fetch(base + '/ui/assets/dashboard.js')).headers.get('content-type')).toContain('text/javascript');
    expect((await fetch(base + '/v1/identity')).status).toBe(401);
  });

  it('reports service state and provides a bounded read-only memory browser', async () => {
    const { base } = await fixture();
    const status = await (await fetch(base + '/ui/api/status')).json() as Record<string, unknown>;
    expect(status).toMatchObject({ ready: true, agents: ['nova'], ingestion: { source: 'agentsview', stores_conversations: false }, agentsview_url: 'https://agentsview.example.com' });
    const listing = await (await fetch(base + '/ui/api/agents/nova/notes')).json() as { notes: Array<{ path: string }> };
    expect(listing.notes.map(note => note.path)).toEqual(['MEMORY.md']);
    const encoded = Buffer.from('MEMORY.md').toString('base64url');
    const note = await (await fetch(`${base}/ui/api/agents/nova/notes/${encoded}`)).json() as { content: string };
    expect(note.content).toContain('Remembers the orchard');
    expect((await fetch(base + '/ui/api/agents/unknown/notes')).status).toBe(400);
    const changeResponse = await fetch(base + '/ui/api/agents/nova/changes/2026-09-15'); const changeBody = await changeResponse.text(); expect(changeResponse.status).toBe(200);
    const changes = JSON.parse(changeBody) as { runs: unknown[]; files: Array<{ before: string }> };
    expect(changes.runs).toHaveLength(1); expect(changes.files[0]!.before).toContain('Old orchard');
    const dream = await (await fetch(base + '/ui/api/agents/nova/dreams/12345678-1234-4234-8234-123456789abc')).json() as { files: unknown[] };
    expect(dream.files).toHaveLength(1);
    expect((await fetch(base + '/ui/api/missing')).status).toBe(404);
  });

  it('queues only validated operational actions and exposes recent jobs', async () => {
    const { base, jobs } = await fixture();
    const action = (value: unknown, contentType = 'application/json') => fetch(base + '/ui/api/actions', { method: 'POST', headers: { 'content-type': contentType }, body: JSON.stringify(value) });
    expect((await action({ operation: 'dream', agent: 'nova' })).status).toBe(202);
    expect((await action({ operation: 'reindex' })).status).toBe(202);
    expect((await action({ operation: 'snapshot' })).status).toBe(202);
    expect((await action({ operation: 'import' })).status).toBe(400);
    expect((await action({ operation: 'dream', agent: 'unknown' })).status).toBe(400);
    expect((await action({ operation: 'reindex' }, 'text/plain')).status).toBe(400);
    expect((await fetch(base + '/ui/api/actions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(65537) })).status).toBe(413);
    await jobs.settled();
    const result = await (await fetch(base + '/ui/api/jobs')).json() as { jobs: Array<{ id: string; state: string }> };
    expect(result.jobs).toHaveLength(3); expect(result.jobs.every(job => job.state === 'succeeded')).toBe(true);
    expect((await fetch(base + '/ui/api/jobs/' + result.jobs[0]!.id)).status).toBe(200);
  });

  it('shows Carlos only to the matching account on the trusted proxy, per request', async () => {
    const { base, visibleAgents } = await fixture({ email: 'operator@example.com', trustedProxyHost: '127.0.0.1' });
    const status = (headers?: HeadersInit) => fetch(base + '/ui/api/status', { headers });
    const list = (headers?: HeadersInit) => fetch(base + '/ui/api/agents/carlos/notes', { headers });
    const notePath = Buffer.from('MEMORY.md').toString('base64url');
    const note = (headers?: HeadersInit) => fetch(base + '/ui/api/agents/carlos/notes/' + notePath, { headers });
    const action = (headers?: HeadersInit) => fetch(base + '/ui/api/actions', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ operation: 'dream', agent: 'carlos' }) });
    const owner = { 'x-forwarded-user': 'operator@example.com' };
    const visitorStatus = await (await status()).json() as { agents: string[]; reconciliation: { last_error: string | null; diagnostics: Array<{path: string}> } };
    expect(visitorStatus.agents).toEqual(['nova']);
    expect(visitorStatus.reconciliation.last_error).toBeNull();
    expect(visitorStatus.reconciliation.diagnostics.map(value => value.path)).toEqual(['agents/nova/MEMORY.md']);
    expect((await list()).status).toBe(403);
    expect((await note()).status).toBe(403);
    expect((await fetch(base + '/ui/api/agents/carlos/changes')).status).toBe(403);
    expect((await fetch(base + '/ui/api/agents/carlos/dreams/12345678-1234-4234-8234-123456789abc')).status).toBe(403);
    expect((await action()).status).toBe(403);
    expect((await list({ 'x-forwarded-user': 'agent@example.com' })).status).toBe(403);
    visibleAgents.push('newagent'); // Carlos is not configured; the owner view discovers it independently.
    expect((await (await status()).json()).agents).toEqual(['nova', 'newagent']);
    const ownerStatus = await (await status(owner)).json() as { agents: string[]; reconciliation: { diagnostics: Array<{path: string}> } };
    expect(ownerStatus.agents).toEqual(['nova', 'newagent', 'carlos']);
    expect(ownerStatus.reconciliation.diagnostics.map(value => value.path)).toContain('agents/carlos/private.md');
    const listing = await (await list(owner)).json() as { notes: Array<{path: string}> };
    expect(listing.notes.map(value => value.path)).toEqual(['MEMORY.md']);
    expect((await (await note(owner)).json()).content).toContain('A private Carlos fact');
    expect((await action(owner)).status).toBe(503);
    expect((await list()).status).toBe(403); // No cached authorization from the previous request.
    expect((await fetch(base + '/ui/api/agents/%ZZ/notes')).status).toBe(400);
  });

  it('hides Carlos and unscoped dream job results from other dashboard viewers', async () => {
    const { base, jobs } = await fixture({ email: 'operator@example.com', trustedProxyHost: '127.0.0.1' });
    const carlos = await jobs.enqueue('dream', async () => ({ private: 'Carlos result' }), 'carlos');
    const legacy = await jobs.enqueue('dream', async () => ({ private: 'Unknown target' }));
    const nova = await jobs.enqueue('dream', async () => ({ public: 'Nova result' }), 'nova');
    await jobs.settled();
    const list = async (headers?: HeadersInit) => (await (await fetch(base + '/ui/api/jobs', { headers })).json() as { jobs: Array<{ id: string }> }).jobs.map(job => job.id);
    const owner = { 'x-forwarded-user': 'operator@example.com' };
    expect(await list()).toEqual([nova.job_id]);
    expect((await fetch(base + '/ui/api/jobs/' + carlos.job_id)).status).toBe(403);
    expect((await fetch(base + '/ui/api/jobs/' + legacy.job_id)).status).toBe(403);
    expect((await fetch(base + '/ui/api/jobs/' + nova.job_id)).status).toBe(200);
    expect(await list(owner)).toEqual([nova.job_id, legacy.job_id, carlos.job_id]);
    expect((await (await fetch(base + '/ui/api/jobs/' + carlos.job_id, { headers: owner })).json()).result).toEqual({ private: 'Carlos result' });
  });

  it('allows only the verified owner to run a configured Carlos dream', async () => {
    const { base, jobs } = await fixture({ email: 'operator@example.com', trustedProxyHost: '127.0.0.1' }, true);
    const call = (headers?: HeadersInit) => fetch(base + '/ui/api/actions', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ operation: 'dream', agent: 'carlos' }) });
    expect((await call()).status).toBe(403);
    const response = await call({ 'x-forwarded-user': 'operator@example.com' });
    expect(response.status).toBe(202); const { job_id } = await response.json() as { job_id: string };
    await jobs.settled(); expect(jobs.get(job_id)).toMatchObject({ target: 'carlos', state: 'succeeded', result: { agent: 'carlos' } });
  });

  it('does not show another namespace dream as a Carlos operation', async () => {
    const { base, jobs } = await fixture({ email: 'operator@example.com', trustedProxyHost: '127.0.0.1' });
    const carlos = await jobs.enqueue('dream', async () => ({ agent: 'carlos', state: 'succeeded' }), 'carlos');
    const legacyOri = await jobs.enqueue('dream', async () => ({ agent: 'nova', state: 'succeeded' }));
    const nova = await jobs.enqueue('dream', async () => ({ agent: 'nova', state: 'succeeded' }), 'nova');
    const global = await jobs.enqueue('snapshot', async () => ({ ready: true }));
    await jobs.settled();
    const owner = { 'x-forwarded-user': 'operator@example.com' };
    const list = async (agent: string, headers?: HeadersInit) => { const response = await fetch(base + '/ui/api/jobs?agent=' + agent, { headers }); const value = await response.json() as { jobs: Array<{ id: string }> }; expect(response.status, JSON.stringify(value)).toBe(200); return value.jobs.map(job => job.id); };
    expect(await list('carlos', owner)).toEqual([global.job_id, carlos.job_id]);
    expect(await list('nova', owner)).toEqual([global.job_id, nova.job_id, legacyOri.job_id]);
    expect(await list('nova')).toEqual([global.job_id, nova.job_id]);
    expect((await fetch(base + '/ui/api/jobs?agent=carlos')).status).toBe(403);
    expect((await fetch(base + '/ui/api/jobs?agent=unknown', { headers: owner })).status).toBe(400);
  });

  it('rejects a claimed owner header unless it comes from the named proxy socket', async () => {
    const { base } = await fixture({ email: 'operator@example.com', trustedProxyHost: '192.0.2.1' });
    const headers = { 'x-forwarded-user': 'operator@example.com' };
    expect((await (await fetch(base + '/ui/api/status', { headers })).json()).agents).toEqual(['nova']);
    expect((await fetch(base + '/ui/api/agents/carlos/notes', { headers })).status).toBe(403);
  });
});
