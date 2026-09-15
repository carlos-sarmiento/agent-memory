import { randomUUID } from 'node:crypto';
import { decodeRecord, encodeRecord, type Changes, type MarkdownStore, type Snapshot } from '@oripoto/memory-core';
import { z } from 'zod';

const fileSchema = z.strictObject({
  path: z.string(), operation: z.enum(['added', 'modified', 'deleted']),
  before: z.string().nullable(), after: z.string().nullable(),
});
export const dreamManifestSchema = z.strictObject({
  version: z.literal(1), run_id: z.string().uuid(), agent: z.string(),
  trigger: z.enum(['scheduled', 'manual']), scheduled_at: z.string().datetime().nullable(),
  started_at: z.string().datetime(), completed_at: z.string().datetime(), local_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  candidates: z.number().int().nonnegative(), applied: z.number().int().nonnegative(), degraded: z.number().int().nonnegative(),
  files: z.array(fileSchema),
});
export type DreamManifest = z.infer<typeof dreamManifestSchema>;
export type DreamFileDelta = z.infer<typeof fileSchema>;

export function isCuratedMemoryPath(path: string): boolean {
  return /^agents\/[^/]+\/(?:MEMORY\.md|DREAMS\.md|memory\/.*)$/.test(path);
}

export function localDate(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function createDreamManifest(input: {
  agent: string; trigger: 'scheduled' | 'manual'; scheduledAt?: string; startedAt: Date; completedAt: Date; timezone: string;
  candidates: number; applied: number; degraded: number; expected: Snapshot; changes: Changes;
}): DreamManifest {
  const files: DreamFileDelta[] = [];
  for (const [path, after] of [...input.changes].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isCuratedMemoryPath(path)) continue;
    const before = input.expected.get(path) ?? null;
    if (before === after) continue;
    files.push({ path, operation: before === null ? 'added' : after === null ? 'deleted' : 'modified', before, after });
  }
  return {
    version: 1, run_id: randomUUID(), agent: input.agent, trigger: input.trigger, scheduled_at: input.scheduledAt ?? null,
    started_at: input.startedAt.toISOString(), completed_at: input.completedAt.toISOString(), local_date: localDate(input.completedAt, input.timezone),
    candidates: input.candidates, applied: input.applied, degraded: input.degraded, files,
  };
}

export function manifestPath(manifest: DreamManifest): string {
  return `agents/${manifest.agent}/.state/dream-runs/${manifest.completed_at.replaceAll(':', '-')}-${manifest.run_id}.md`;
}

export function encodeDreamManifest(manifest: DreamManifest): string {
  return encodeRecord(manifest.agent, 'dream-run', manifest.run_id, manifest);
}

export function readDreamManifests(store: MarkdownStore, agent: string): DreamManifest[] {
  const prefix = `agents/${agent}/.state/dream-runs/`;
  return [...store.snapshot()].filter(([path]) => path.startsWith(prefix)).map(([, content]) => {
    const record = decodeRecord(content);
    if (record.agent !== agent || record.namespace !== 'dream-run') throw new Error('Dream manifest identity mismatch');
    return dreamManifestSchema.parse(record.value);
  }).sort((a, b) => b.completed_at.localeCompare(a.completed_at));
}

export function aggregateDailyDelta(manifests: DreamManifest[]): DreamFileDelta[] {
  const files = new Map<string, DreamFileDelta>();
  for (const manifest of [...manifests].sort((a, b) => a.completed_at.localeCompare(b.completed_at))) {
    for (const change of manifest.files) {
      const prior = files.get(change.path);
      const before = prior ? prior.before : change.before;
      const after = change.after;
      if (before === after) files.delete(change.path);
      else files.set(change.path, { path: change.path, operation: before === null ? 'added' : after === null ? 'deleted' : 'modified', before, after });
    }
  }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}
