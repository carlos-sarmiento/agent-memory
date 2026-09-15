import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MarkdownStore } from '@oripoto/memory-core';
import { DreamScheduler, latestOccurrence } from '../src/scheduler.js';

it('runs skipped local time at the first valid minute and repeated time at its first occurrence', () => {
  expect(latestOccurrence('30 2 * * *', 'America/Chicago', new Date('2026-03-08T08:00:00Z')).scheduled_at).toBe('2026-03-08T08:00:00.000Z');
  expect(latestOccurrence('30 2 * * *', 'America/Chicago', new Date('2026-03-08T07:59:59Z')).scheduled_at).toBe('2026-03-07T08:30:00.000Z');
  for (const time of ['2026-11-01T06:30:00Z', '2026-11-01T07:15:00Z', '2026-11-01T07:30:00Z']) expect(latestOccurrence('30 1 * * *', 'America/Chicago', new Date(time)).scheduled_at).toBe('2026-11-01T06:30:00.000Z');
  // A half-hour transition must use the same gap rule.
  expect(latestOccurrence('15 2 * * *', 'Australia/Lord_Howe', new Date('2026-10-03T15:30:00Z')).scheduled_at).toBe('2026-10-03T15:30:00.000Z');
});

it('persists only the latest missed sweep, sorts agents, and continues after one fails across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dream-scheduler-')); let store = await MarkdownStore.open(root);
  const seen: string[] = []; let beforeSweeps = 0; let afterSweeps = 0;
  const run = async (agent: string) => { seen.push(agent); if (agent === 'a') throw new Error('Agent failure'); return { agent, state: 'succeeded' as const, attempts: 1, candidates: 0, applied: 0, degraded: 0 }; };
  const options = { frequency: '0 3 * * *', timezone: 'America/Chicago', agents: { b: {}, a: {} }, run, beforeSweep: async () => { beforeSweeps++; }, afterSweep: async () => { afterSweeps++; } };
  let scheduler = new DreamScheduler({ ...options, store });
  try {
    await scheduler.tick(new Date('2026-09-06T12:00:00Z')); expect(seen).toEqual(['a', 'b']);
    await scheduler.tick(new Date('2026-09-06T13:00:00Z')); expect(seen).toEqual(['a', 'b']);
    scheduler.stop(); await store.close(); store = await MarkdownStore.open(root); scheduler = new DreamScheduler({ ...options, store });
    await scheduler.tick(new Date('2026-09-06T14:00:00Z')); expect(seen).toHaveLength(2);
    await scheduler.tick(new Date('2026-09-20T12:00:00Z')); expect(seen).toEqual(['a', 'b', 'a', 'b']);
    expect({ beforeSweeps, afterSweeps }).toEqual({ beforeSweeps: 2, afterSweeps: 2 });
    expect(store.read('agents/a/.state/scheduler.md')).toContain('2026-09-20T08:00:00.000Z');
  } finally { scheduler.stop(); await scheduler.settled(); await store.close(); await rm(root, { recursive: true, force: true }); }
});
