import { expect, it } from 'vitest';
import { aggregateDailyDelta, createDreamManifest, isCuratedMemoryPath, type DreamManifest } from '../src/dream-history.js';

it('keeps only curated memory in dream manifests', () => {
  const expected = new Map([['agents/nova/MEMORY.md', 'before'], ['agents/nova/.state/private.md', 'private']]);
  const manifest = createDreamManifest({ agent: 'nova', trigger: 'manual', startedAt: new Date('2026-09-15T10:00:00Z'), completedAt: new Date('2026-09-15T10:01:00Z'), timezone: 'America/Chicago', candidates: 2, applied: 1, degraded: 0, expected, changes: new Map([['agents/nova/MEMORY.md', 'after'], ['agents/nova/.state/private.md', 'changed']]) });
  expect(manifest.files).toEqual([{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: 'before', after: 'after' }]);
  expect(isCuratedMemoryPath('agents/nova/memory/fact.md')).toBe(true); expect(isCuratedMemoryPath('agents/nova/.state/session.md')).toBe(false);
});

it('aggregates a day from earliest before to latest after and removes net-zero files', () => {
  const base = { version: 1 as const, agent: 'nova', trigger: 'scheduled' as const, scheduled_at: null, started_at: '2026-09-15T08:00:00.000Z', local_date: '2026-09-15', candidates: 1, applied: 1, degraded: 0 };
  const runs: DreamManifest[] = [
    { ...base, run_id: '12345678-1234-4234-8234-123456789abc', completed_at: '2026-09-15T08:01:00.000Z', files: [{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: 'one', after: 'two' }, { path: 'agents/nova/memory/temp.md', operation: 'added', before: null, after: 'temporary' }] },
    { ...base, run_id: '22345678-1234-4234-8234-123456789abc', completed_at: '2026-09-15T09:01:00.000Z', files: [{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: 'two', after: 'three' }, { path: 'agents/nova/memory/temp.md', operation: 'deleted', before: 'temporary', after: null }] },
  ];
  expect(aggregateDailyDelta(runs)).toEqual([{ path: 'agents/nova/MEMORY.md', operation: 'modified', before: 'one', after: 'three' }]);
});
