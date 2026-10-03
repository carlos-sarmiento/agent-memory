import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownStore, encodeRecord, type MarkdownStore as Store } from '@oripoto/memory-core';
import { encodeDreamManifest, manifestPath, type DreamManifest } from '../src/dream-history.js';
import {
  buildDreamActivity, DREAM_ACTIVITY_LIMIT, DREAM_ACTIVITY_RUN_LIMIT, dreamActivityPath,
  readDreamAttempts, writeDreamAttempt, type DreamAttempt,
} from '../src/dream-activity.js';
import { readDreamSchedulerState } from '../src/scheduler.js';

const AGENT = 'nova';

function attempt(overrides: Partial<DreamAttempt> = {}): DreamAttempt {
  return {
    version: 1, id: randomUUID(), agent: AGENT, trigger: 'manual', scheduled_at: null,
    started_at: '2026-09-15T08:00:00.000Z', completed_at: '2026-09-15T08:01:00.000Z',
    state: 'succeeded', attempts: 1, candidates: 1, applied: 1, degraded: 0, file_count: 0, run_id: null, reason: null,
    ...overrides,
  };
}

function manifest(overrides: Partial<DreamManifest> = {}): DreamManifest {
  return {
    version: 1, run_id: randomUUID(), agent: AGENT, trigger: 'scheduled', scheduled_at: '2026-09-15T08:00:00.000Z',
    started_at: '2026-09-15T08:00:00.000Z', completed_at: '2026-09-15T08:01:00.000Z', local_date: '2026-09-15',
    candidates: 1, applied: 1, degraded: 0, files: [{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: 'one', after: 'two' }],
    ...overrides,
  };
}

describe('dream activity', () => {
  let store: Store; let root: string;
  afterEach(async () => { await store?.close(); if (root) await rm(root, { recursive: true, force: true }); });
  async function open(): Promise<void> {
    root = await mkdtemp(join(tmpdir(), 'memory-dream-activity-'));
    store = await MarkdownStore.open(join(root, 'repo'));
  }
  async function seedManifest(m: DreamManifest): Promise<void> {
    await store.mutate(() => ({ changes: new Map([[manifestPath(m), encodeDreamManifest(m)]]), result: undefined }));
  }

  it('dreamActivityPath is stable per agent and id', () => {
    const id = randomUUID();
    expect(dreamActivityPath(AGENT, id)).toBe('.state/dream-activity/nova/' + id + '.md');
    expect(dreamActivityPath('other', id)).toBe('.state/dream-activity/other/' + id + '.md');
  });

  it('persists a manual attempt and reports it as a bounded run', async () => {
    await open();
    const id = randomUUID(); const rec = attempt({ id, completed_at: '2026-09-15T09:00:00.000Z', reason: 'Manual dream did not converge' });
    await writeDreamAttempt(store, rec);
    expect(readDreamAttempts(store, AGENT)).toEqual([rec]);
    const activity = buildDreamActivity({ store, agent: AGENT });
    expect(activity.agent_id).toBe(AGENT);
    expect(activity.schedule).toEqual({ enabled: false, running: false, queued: false, frequency: null, timezone: null });
    expect(activity.last_run).toBeNull();
    expect(activity.latest_occurrence).toBeNull();
    expect(activity.runs).toEqual([{ id, trigger: 'manual', scheduled_at: null, started_at: rec.started_at, completed_at: rec.completed_at, state: 'succeeded', attempts: 1, candidates: 1, applied: 1, degraded: 0, file_count: 0, local_date: null, run_id: null, reason: 'Manual dream did not converge' }]);
  });

  it('reports a no-change success through a zero-file manifest', async () => {
    await open();
    const m = manifest({ files: [], completed_at: '2026-09-15T08:05:00.000Z' });
    await seedManifest(m);
    const rec = attempt({ run_id: m.run_id, completed_at: m.completed_at, state: 'succeeded' });
    await writeDreamAttempt(store, rec);
    const run = buildDreamActivity({ store, agent: AGENT }).runs[0]!;
    expect(run).toMatchObject({ state: 'succeeded', run_id: m.run_id, local_date: '2026-09-15', file_count: 0, reason: null, attempts: 1 });
  });

  it('reports a failed sweep with its fixed reason and no manifest', async () => {
    await open();
    const rec = attempt({ state: 'failed', completed_at: '2026-09-15T08:30:00.000Z', reason: 'Dream promotion failed' });
    await writeDreamAttempt(store, rec);
    const run = buildDreamActivity({ store, agent: AGENT }).runs[0]!;
    expect(run.state).toBe('failed');
    expect(run.reason).toBe('Dream promotion failed');
    expect(run.local_date).toBeNull();
  });

  it('reports a deferred run with a scheduled occurrence', async () => {
    await open();
    const rec = attempt({ trigger: 'scheduled', scheduled_at: '2026-09-15T03:00:00.000Z', state: 'deferred', completed_at: '2026-09-15T08:40:00.000Z', reason: 'Dream sweep cancelled or deadline exceeded' });
    await writeDreamAttempt(store, rec);
    const run = buildDreamActivity({ store, agent: AGENT }).runs[0]!;
    expect(run).toMatchObject({ trigger: 'scheduled', state: 'deferred', reason: 'Dream sweep cancelled or deadline exceeded' });
  });

  it('surfaces the durable scheduler record as latest_occurrence with recorded schedule', async () => {
    await open();
    const activity = buildDreamActivity({
      store, agent: AGENT,
      scheduler: { frequency: '0 3 * * *', timezone: 'America/Chicago', scheduled_at: '2026-09-15T03:00:00.000Z', local_key: '2026-09-15T03:00', started_at: '2026-09-15T08:00:00.000Z', completed_at: null, state: 'running' },
      configured: { frequency: '0 6 * * *', timezone: 'UTC' },
    });
    expect(activity.latest_occurrence).toMatchObject({ trigger: 'scheduled', state: 'running', local_key: '2026-09-15T03:00', frequency: '0 3 * * *', timezone: 'America/Chicago', completed_at: null });
    expect(activity.schedule.frequency).toBe('0 6 * * *');
    expect(activity.schedule.timezone).toBe('UTC');
  });

  it('keeps the current configured schedule distinct from the recorded one', async () => {
    await open();
    const without = buildDreamActivity({ store, agent: AGENT, scheduler: { frequency: '0 3 * * *', timezone: 'America/Chicago', scheduled_at: '2026-09-15T03:00:00.000Z', local_key: '2026-09-15T03:00', started_at: '2026-09-15T08:00:00.000Z', completed_at: '2026-09-15T08:01:00.000Z', state: 'succeeded' } });
    expect(without.schedule.frequency).toBeNull();
    expect(without.schedule.timezone).toBeNull();
    expect(without.latest_occurrence).toMatchObject({ frequency: '0 3 * * *', timezone: 'America/Chicago' });
  });

  it('rejects corrupt or mismatched attempt records', async () => {
    await open();
    const id = randomUUID(); const rec = attempt({ id });
    const good = encodeRecord(AGENT, 'dream-activity', id, rec);
    const corruptCases: Array<[string, string]> = [
      ['wrong namespace', encodeRecord(AGENT, 'dream-run', id, rec)],
      ['wrong agent', encodeRecord('other', 'dream-activity', id, rec)],
      ['wrong key', encodeRecord(AGENT, 'dream-activity', randomUUID(), rec)],
      ['schema invalid', encodeRecord(AGENT, 'dream-activity', id, { ...rec, version: 2 })],
    ];
    for (const [label, bytes] of corruptCases) {
      await store.mutate(() => ({ changes: new Map([[dreamActivityPath(AGENT, id), bytes]]), result: undefined }));
      expect(() => readDreamAttempts(store, AGENT), label).toThrow('Dream activity records are corrupt');
      expect(() => buildDreamActivity({ store, agent: AGENT }), label).toThrow('Dream activity records are corrupt');
      await store.mutate(() => ({ changes: new Map([[dreamActivityPath(AGENT, id), null]]), result: undefined }));
    }
    await store.mutate(() => ({ changes: new Map([[dreamActivityPath(AGENT, id), good]]), result: undefined }));
    expect(readDreamAttempts(store, AGENT)).toEqual([rec]);
  });

  it('validates structural attempt input before persisting', async () => {
    await open();
    await expect(writeDreamAttempt(store, attempt({ id: 'not-a-uuid' }))).rejects.toThrow();
    await expect(writeDreamAttempt(store, attempt({ attempts: -1 }))).rejects.toThrow();
    // An over-long reason is sanitized (clipped), not rejected — see the dedicated reason test.
    expect(store.snapshot().size).toBe(0);
  });

  it('overwrites an existing id in place instead of ranking a duplicate', async () => {
    await open();
    const id = randomUUID();
    await writeDreamAttempt(store, attempt({ id, reason: 'first' }));
    await writeDreamAttempt(store, attempt({ id, reason: 'second', completed_at: '2026-09-15T09:30:00.000Z' }));
    expect(readDreamAttempts(store, AGENT)).toEqual([attempt({ id, reason: 'second', completed_at: '2026-09-15T09:30:00.000Z' })]);
    expect(buildDreamActivity({ store, agent: AGENT }).runs.filter(run => run.id === id)).toHaveLength(1);
  });

  it('drops later rows that share a run_id', async () => {
    await open();
    const runId = randomUUID();
    await writeDreamAttempt(store, attempt({ run_id: runId, completed_at: '2026-09-15T08:01:00.000Z', state: 'failed', reason: 'old failed attempt' }));
    await writeDreamAttempt(store, attempt({ run_id: runId, completed_at: '2026-09-15T08:05:00.000Z', state: 'succeeded' }));
    const runs = buildDreamActivity({ store, agent: AGENT }).runs;
    expect(runs.filter(run => run.run_id === runId)).toHaveLength(1);
    expect(runs[0]!).toMatchObject({ run_id: runId, state: 'succeeded', completed_at: '2026-09-15T08:05:00.000Z' });
  });

  it('reports legacy manifests without an attempt record as unknown', async () => {
    await open();
    const m = manifest({ completed_at: '2026-09-15T08:20:00.000Z', files: [{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: 'a', after: 'b' }, { path: 'agents/nova/memory/extra.md', operation: 'added', before: null, after: 'c' }] });
    await seedManifest(m);
    const run = buildDreamActivity({ store, agent: AGENT }).runs[0]!;
    expect(run).toMatchObject({ id: m.run_id, state: 'unknown', attempts: null, run_id: m.run_id, local_date: '2026-09-15', file_count: 2, reason: null, trigger: 'scheduled' });
  });

  it('caps the run list to the requested limit clamped to the retention bound', async () => {
    await open();
    for (let i = 0; i < 3; i++) await writeDreamAttempt(store, attempt({ completed_at: '2026-09-15T0' + i + ':00:00.000Z' }));
    expect(buildDreamActivity({ store, agent: AGENT }).runs).toHaveLength(3);
    expect(buildDreamActivity({ store, agent: AGENT, limit: 2 }).runs).toHaveLength(2);
    expect(buildDreamActivity({ store, agent: AGENT, limit: 0 }).runs).toHaveLength(1);
    expect(buildDreamActivity({ store, agent: AGENT, limit: -5 }).runs).toHaveLength(1);
    expect(Math.min(DREAM_ACTIVITY_RUN_LIMIT, DREAM_ACTIVITY_LIMIT)).toBe(DREAM_ACTIVITY_RUN_LIMIT);
  });

  it('prunes to the retention limit once a window exceeds it', async () => {
    await open();
    const oldest = attempt({ completed_at: '2026-09-15T00:00:00.000Z' });
    await writeDreamAttempt(store, oldest);
    for (let i = 1; i <= DREAM_ACTIVITY_LIMIT; i++) {
      const stamp = '2026-09-15T' + String(Math.floor(i / 60)).padStart(2, '0') + ':' + String(i % 60).padStart(2, '0') + ':00.000Z';
      await writeDreamAttempt(store, attempt({ completed_at: stamp }));
    }
    // 101 writes total; only the newest 100 are retained and the oldest is pruned.
    const retained = readDreamAttempts(store, AGENT);
    expect(retained).toHaveLength(DREAM_ACTIVITY_LIMIT);
    expect(retained.some(record => record.completed_at === '2026-09-15T00:00:00.000Z')).toBe(false);
  });

  it('returns null for a malformed or mismatched scheduler envelope instead of throwing', async () => {
    await open();
    const path = 'agents/nova/.state/scheduler.md';
    await store.mutate(() => ({ changes: new Map([[path, 'this is not a valid record envelope']]), result: undefined }));
    expect(readDreamSchedulerState(store, AGENT)).toBeNull();
    await store.mutate(() => ({ changes: new Map([[path, encodeRecord(AGENT, 'other-namespace', 'dreaming', { state: 'running' })]]), result: undefined }));
    expect(readDreamSchedulerState(store, AGENT)).toBeNull();
    // A well-formed record is still readable.
    const good = encodeRecord(AGENT, 'scheduler', 'dreaming', { frequency: '0 3 * * *', timezone: 'America/Chicago', scheduled_at: '2026-09-15T03:00:00.000Z', local_key: '2026-09-15T03:00', started_at: '2026-09-15T08:00:00.000Z', completed_at: null, state: 'running' });
    await store.mutate(() => ({ changes: new Map([[path, good]]), result: undefined }));
    expect(readDreamSchedulerState(store, AGENT)).toMatchObject({ frequency: '0 3 * * *', state: 'running' });
  });

  it('does not let a corrupt existing record block a new outcome write', async () => {
    await open();
    await writeDreamAttempt(store, attempt());
    const corruptId = randomUUID();
    await store.mutate(() => ({ changes: new Map([[dreamActivityPath(AGENT, corruptId), encodeRecord(AGENT, 'dream-activity', corruptId, { ...attempt({ id: corruptId }), version: 2 })]]), result: undefined }));
    // The write must proceed even though the corrupt record is still on disk.
    await expect(writeDreamAttempt(store, attempt())).resolves.toBeUndefined();
    const snapshot = [...store.snapshot().keys()].filter(path => path.startsWith('.state/dream-activity/nova/'));
    expect(snapshot.length).toBe(3); // two valid + one corrupt, all present
  });

  it('bounds and normalizes a verbose reason at the write boundary', async () => {
    await open();
    await writeDreamAttempt(store, attempt({ reason: 'x'.repeat(300) }));
    expect(readDreamAttempts(store, AGENT)[0]!.reason).toBe('x'.repeat(200));
    await writeDreamAttempt(store, attempt({ id: randomUUID(), completed_at: '2026-09-15T09:00:00.000Z', reason: 'a\n\nb   c' }));
    expect(readDreamAttempts(store, AGENT).find(record => record.completed_at === '2026-09-15T09:00:00.000Z')!.reason).toBe('a b c');
  });
});
