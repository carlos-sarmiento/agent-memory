import { randomBytes } from 'node:crypto';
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

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'memory-dashboard-'));
    const store = await MarkdownStore.open(join(root, 'repo'));
    const notes = new NoteRepository(store);
    const index = await SearchIndex.open(notes, ['nova'], join(root, 'cache'));
    const jobs = new AdminJobs(store);
    const token = randomBytes(32).toString('base64url');
    await notes.write('nova', { operation: 'create', path: 'MEMORY.md', content: '- Remembers the orchard.\n' }, 'dashboard-fixture');
    const manifest: DreamManifest = {
      version: 1, run_id: '12345678-1234-4234-8234-123456789abc', agent: 'nova', trigger: 'scheduled', scheduled_at: '2026-09-15T08:00:00.000Z',
      started_at: '2026-09-15T08:00:00.000Z', completed_at: '2026-09-15T08:01:00.000Z', local_date: '2026-09-15', candidates: 1, applied: 1, degraded: 0,
      files: [{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: '- Old orchard.\n', after: '- Remembers the orchard.\n' }],
    };
    await store.mutate(() => ({ changes: new Map([[manifestPath(manifest), encodeDreamManifest(manifest)]]), result: undefined }));
    const server = createMemoryHttpServer({
      notes, index, agents: { nova: { token } }, ready: () => true,
      dashboard: {
        agents: ['nova'], notes, store, jobs, ready: () => true,
        status: () => ({ ready: true, index: { ready: true }, dreaming: { nova: { enabled: true } }, scheduler: { enabled: true }, snapshots: { enabled: true }, reconciliation: { last_error: null, diagnostics: [] } }),
        reindex: async () => ({ indexed: true }), dream: async agent => ({ agent }), snapshot: async () => ({ snapshot: true }),
      },
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    cleanups.push(async () => { jobs.stop(); await jobs.settled(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await index.close(); await store.close(); await rm(root, { recursive: true, force: true }); });
    return { base, jobs };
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
});
