import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { MarkdownStore, encodeRecord, decodeRecord } from '@oripoto/memory-core';
import { AdminJobs } from '../src/admin.js';
it('recovers interrupted jobs explicitly and retains the most recent 100 completed results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-admin-jobs-')); const store = await MarkdownStore.open(root);
  const jobs = new AdminJobs(store); const interrupted = randomUUID();
  try {
    await store.mutate(() => {
      const changes = new Map<string, string>();
      for (let i = 0; i < 103; i++) {
        const id = randomUUID(); const date = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
        changes.set(`.state/admin-jobs/${id}.md`, encodeRecord('@service', 'admin-job', id, { id, operation: 'reindex', state: 'succeeded', created_at: date, completed_at: date, result: i }));
      }
      changes.set(`.state/admin-jobs/${interrupted}.md`, encodeRecord('@service', 'admin-job', interrupted, { id: interrupted, operation: 'snapshot', state: 'running', created_at: new Date().toISOString(), completed_at: null }));
      return { changes, result: undefined };
    });
    await jobs.recover(); expect(jobs.get(interrupted)).toMatchObject({ state: 'failed', error: 'Operation interrupted by service restart' });
    const records = [...store.snapshot()].filter(([path]) => path.startsWith('.state/admin-jobs/')).map(([, bytes]) => decodeRecord(bytes).value as { result?: number });
    expect(records).toHaveLength(100); expect(records.some(record => record.result === 0)).toBe(false); expect(records.some(record => record.result === 102)).toBe(true);
  } finally { jobs.stop(); await jobs.settled(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('bounds concurrent admission atomically and serializes work without losing queued job records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-admin-queue-')); const store = await MarkdownStore.open(root);
  const jobs = new AdminJobs(store); const resume = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>(); let running = 0;
  try {
    const submitted = await Promise.allSettled(Array.from({ length: 101 }, () => jobs.enqueue('reindex', async () => { running++; entered.resolve(); await resume.promise; running--; return { ready: true }; })));
    expect(submitted.filter(result => result.status === 'fulfilled')).toHaveLength(100);
    expect(submitted.filter(result => result.status === 'rejected')).toHaveLength(1); await entered.promise; expect(running).toBe(1);
    resume.resolve(); await jobs.settled();
    for (const result of submitted) if (result.status === 'fulfilled') expect(jobs.get(result.value.job_id)).toMatchObject({ state: 'succeeded' });
  } finally { resume.resolve(); jobs.stop(); await jobs.settled(); await store.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);

it('does not label a returned failed or deferred dream outcome as successful', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-dream-outcome-')); const store = await MarkdownStore.open(root); const jobs = new AdminJobs(store);
  try {
    for (const state of ['failed', 'deferred'] as const) {
      const result = { agent: 'carlos', state, reason: 'Dream did not complete', candidates: 0, applied: 0 };
      const { job_id } = await jobs.enqueue('dream', async () => result, 'carlos');
      await jobs.settled();
      expect(jobs.get(job_id)).toMatchObject({ state: 'failed', result, error: 'Dream did not complete' });
    }
    const result = { agent: 'carlos', state: 'succeeded', candidates: 0, applied: 0 };
    const { job_id } = await jobs.enqueue('dream', async () => result, 'carlos');
    await jobs.settled();
    expect(jobs.get(job_id)).toMatchObject({ state: 'succeeded', result });
  } finally { jobs.stop(); await jobs.settled(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('persists manual dream retry receipts across restarts and concurrent requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-dream-retry-'));
  let store = await MarkdownStore.open(root); let jobs = new AdminJobs(store); let invoked = 0;
  const work = async () => { invoked++; return { ready: true }; };
  try {
    const first = await Promise.all(Array.from({ length: 5 }, () => jobs.enqueueIdempotentDream('a', 'carlos', 'same-key', work)));
    expect(new Set(first.map(value => value.job_id)).size).toBe(1);
    await expect(jobs.enqueueIdempotentDream('a', 'a', 'same-key', work)).rejects.toMatchObject({ code: 'conflict' });
    const otherCaller = await jobs.enqueueIdempotentDream('b', 'carlos', 'same-key', work);
    expect(otherCaller.job_id).not.toBe(first[0]!.job_id);
    await jobs.settled(); expect(invoked).toBe(2);
    jobs.stop(); await store.close(); store = await MarkdownStore.open(root); jobs = new AdminJobs(store);
    expect(await jobs.enqueueIdempotentDream('a', 'carlos', 'same-key', work)).toEqual(first[0]);
    expect(invoked).toBe(2);
  } finally { jobs.stop(); await jobs.settled(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('exposes authenticated read-only migration previews and explicit apply jobs', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { NoteRepository } = await import('@oripoto/memory-core');
  const { createAdminServer } = await import('../src/admin.js');
  const root = await mkdtemp(join(tmpdir(), 'memory-admin-migration-')); const store = await MarkdownStore.open(join(root, 'repo'));
  const notes = new NoteRepository(store); const jobs = new AdminJobs(store);
  const source = join(root, 'workspace'); await mkdir(source); await writeFile(join(source, 'MEMORY.md'), '- Imported fact.\n');
  const server = createAdminServer({ token: 'fixture-secret', agents: ['juno'], jobs, notes, ready: () => true, status: () => ({}), reindex: async () => ({}), dream: async () => ({}), snapshot: async () => ({}) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (body: unknown, token = 'fixture-secret') => fetch(base + '/admin/migrate-openclaw', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const before = store.snapshot();
    expect((await call({ agent: 'juno', source }, 'wrong')).status).toBe(401);
    expect((await call({ agent: 'unknown', source })).status).toBe(400);
    const response = await call({ agent: 'juno', source }); expect(response.status).toBe(200);
    const plan = await response.json() as { manifest: string; dry_run: boolean; would_import: number };
    expect(plan).toMatchObject({ dry_run: true, would_import: 1 }); expect(new Map(store.snapshot())).toEqual(new Map(before));
    const applied = await call({ agent: 'juno', source, apply: true, expected_manifest: plan.manifest }); expect(applied.status).toBe(202);
    const { job_id } = await applied.json() as { job_id: string }; await jobs.settled();
    expect(jobs.get(job_id)).toMatchObject({ state: 'succeeded', result: { imported: 1 } });
    expect(notes.read('juno', 'MEMORY.md').body).toBe('- Imported fact.\n');
    await writeFile(join(source, 'MEMORY.md'), '- Changed source.\n');
    const stale = await call({ agent: 'juno', source, apply: true, expected_manifest: plan.manifest });
    const staleJob = await stale.json() as { job_id: string }; await jobs.settled();
    expect(jobs.get(staleJob.job_id)).toMatchObject({ state: 'failed', error: 'conflict: Import source changed since preview' });
    expect(notes.read('juno', 'MEMORY.md').body).toBe('- Imported fact.\n');
  } finally { jobs.stop(); await jobs.settled(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await store.close(); await rm(root, { recursive: true, force: true }); }
});
