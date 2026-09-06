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
