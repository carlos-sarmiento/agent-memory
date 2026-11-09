import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownStore, NoteRepository, SearchIndex, encodeRecord, type MarkdownStore as Store } from '@oripoto/memory-core';
import { AdminJobs } from '../src/admin.js';
import { createMemoryHttpServer } from '../src/http.js';
import { encodeDreamManifest, manifestPath, type DreamManifest } from '../src/dream-history.js';
import { writeDreamAttempt } from '../src/dream-activity.js';
import { call, gatewayIdentity, operatorHeaders } from './support/gateway.js';

describe('dashboard dream activity route', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function fixture(): Promise<{ base: string; store: Store }> {
    const root = await mkdtemp(join(tmpdir(), 'memory-dashboard-activity-'));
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
        agents: () => visibleAgents, identity: gatewayIdentity(), notes, store, jobs, ready: () => true,
        status: () => ({ ready: true }),
        reindex: async () => ({}), dream: async agent => ({ agent }), snapshot: async () => ({}),
        dreamStatus: agent => agent === 'nova' ? { enabled: true, running: false, queued: false, last_run: { state: 'succeeded', attempts: 1, candidates: 1, applied: 1, degraded: 0, run_id: manifest.run_id } } : null,
        schedulerState: agent => agent === 'nova' ? { frequency: '0 3 * * *', timezone: 'America/Chicago', scheduled_at: manifest.scheduled_at, local_key: '2026-09-15T03:00', started_at: manifest.started_at, completed_at: manifest.completed_at, state: 'succeeded' } : null,
        // Current configured schedule is reported separately from the durable record above.
        dreamSchedule: agent => agent === 'nova' ? { frequency: '0 3 * * *', timezone: 'America/Chicago' } : null,
      },
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    cleanups.push(async () => { jobs.stop(); await jobs.settled(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await index.close(); await store.close(); await rm(root, { recursive: true, force: true }); });
    return { base, store };
  }

  it('gates activity to admitted operators and rejects unknown agents and non-GET', async () => {
    const { base } = await fixture();
    const get = (path: string, headers = operatorHeaders()) => call(base, path, { headers });
    expect((await get('/ui/api/agents/unknown/activity')).status).toBe(400);
    expect((await get('/ui/api/agents/carlos/activity', {})).status).toBe(401);
    expect((await get('/ui/api/agents/nova/activity', {})).status).toBe(401);
    expect((await get('/ui/api/agents/carlos/activity', operatorHeaders({ 'remote-groups': 'users' }))).status).toBe(403);
    expect((await call(base, '/ui/api/agents/nova/activity', { method: 'POST', headers: operatorHeaders() })).status).toBe(404);
    expect((await get('/ui/api/agents/nova/activity')).json().agent_id).toBe('nova');
    const carlos = (await get('/ui/api/agents/carlos/activity')).json() as { agent_id: string; runs: unknown[]; latest_occurrence: unknown; last_run: unknown; schedule: { enabled: boolean; frequency: string | null } };
    expect(carlos.agent_id).toBe('carlos');
    expect(carlos.runs).toEqual([]);
    expect(carlos.latest_occurrence).toBeNull();
    expect(carlos.last_run).toBeNull();
    expect(carlos.schedule).toMatchObject({ enabled: false, frequency: null });
  });

  it('combines live, scheduler, attempt records and legacy manifests into bounded descending activity', async () => {
    const { base, store } = await fixture();
    const deferredId = randomUUID(); const manualId = randomUUID();
    await writeDreamAttempt(store, { version: 1, id: deferredId, agent: 'nova', trigger: 'manual', scheduled_at: null, started_at: '2026-09-15T08:59:00.000Z', completed_at: '2026-09-15T09:00:00.000Z', state: 'deferred', attempts: 1, candidates: 0, applied: 0, degraded: 0, file_count: 0, run_id: null, reason: 'Dream sweep cancelled or deadline exceeded' });
    await writeDreamAttempt(store, { version: 1, id: manualId, agent: 'nova', trigger: 'manual', scheduled_at: null, started_at: '2026-09-14T08:00:00.000Z', completed_at: '2026-09-14T08:01:00.000Z', state: 'succeeded', attempts: 1, candidates: 2, applied: 1, degraded: 0, file_count: 1, run_id: null, reason: null });
    const body = JSON.stringify((await call(base, '/ui/api/agents/nova/activity', { headers: operatorHeaders() })).json());
    expect(body).not.toContain('orchard');
    expect(body).not.toContain('before');
    const activity = JSON.parse(body) as {
      agent_id: string;
      schedule: { enabled: boolean; running: boolean; queued: boolean; frequency: string | null; timezone: string | null };
      last_run: { state: string; run_id: string | null } | null;
      latest_occurrence: { trigger: string; state: string; local_key: string; completed_at: string | null } | null;
      runs: { id: string; state: string; trigger: string; local_date: string | null; run_id: string | null; reason: string | null }[];
    };
    expect(activity.agent_id).toBe('nova');
    expect(activity.schedule).toEqual({ enabled: true, running: false, queued: false, frequency: '0 3 * * *', timezone: 'America/Chicago' });
    expect(activity.last_run).toMatchObject({ state: 'succeeded', run_id: '12345678-1234-4234-8234-123456789abc' });
    expect(activity.latest_occurrence).toMatchObject({ trigger: 'scheduled', state: 'succeeded', local_key: '2026-09-15T03:00', completed_at: '2026-09-15T08:01:00.000Z' });
    expect(activity.runs.map(run => [run.state, run.trigger])).toEqual([
      ['deferred', 'manual'],
      ['unknown', 'scheduled'],
      ['succeeded', 'manual'],
    ]);
    expect(activity.runs[0]!.id).toBe(deferredId);
    expect(activity.runs[0]!.reason).toBe('Dream sweep cancelled or deadline exceeded');
    expect(activity.runs[1]!).toMatchObject({ run_id: '12345678-1234-4234-8234-123456789abc', local_date: '2026-09-15', reason: null });
    expect(activity.runs[2]!.id).toBe(manualId);
  });

  it('reflects a queued admin dream job in schedule.queued through the scoped predicate', async () => {
    const { base, store } = await fixture();
    const id = randomUUID();
    // Seed a queued dream job for nova directly; dreamStatus reports queued:false, so the
    // flag must come from AdminJobs.hasQueued scanning the full retained window.
    await store.mutate(() => ({ changes: new Map([[`.state/admin-jobs/${id}.md`, encodeRecord('@service', 'admin-job', id, { id, operation: 'dream', target: 'nova', state: 'queued', created_at: '2026-09-15T08:00:00.000Z', completed_at: null })]]), result: undefined }));
    const activity = (await call(base, '/ui/api/agents/nova/activity', { headers: operatorHeaders() })).json() as { schedule: { queued: boolean } };
    expect(activity.schedule.queued).toBe(true);
  });

  it('does not treat a queued job for another agent or operation as queued for this agent', async () => {
    const { base, store } = await fixture();
    const a = randomUUID(); const b = randomUUID();
    await store.mutate(() => ({ changes: new Map([
      [`.state/admin-jobs/${a}.md`, encodeRecord('@service', 'admin-job', a, { id: a, operation: 'dream', target: 'other', state: 'queued', created_at: '2026-09-15T08:00:00.000Z', completed_at: null })],
      [`.state/admin-jobs/${b}.md`, encodeRecord('@service', 'admin-job', b, { id: b, operation: 'snapshot', target: 'nova', state: 'queued', created_at: '2026-09-15T08:00:00.000Z', completed_at: null })],
    ]), result: undefined }));
    const activity = (await call(base, '/ui/api/agents/nova/activity', { headers: operatorHeaders() })).json() as { schedule: { queued: boolean } };
    expect(activity.schedule.queued).toBe(false);
  });
});
