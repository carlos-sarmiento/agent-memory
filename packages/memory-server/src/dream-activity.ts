import { z } from 'zod';
import { MemoryError, agentIdSchema, decodeRecord, encodeRecord, type MarkdownStore } from '@oripoto/memory-core';
import { readDreamManifests, type DreamManifest } from './dream-history.js';
import type {
  DreamActivityLive, DreamActivityLiveRun, DreamActivityLatestOccurrence, DreamActivityOutcome,
  DreamActivityResponse, DreamActivityRun, DreamActivitySchedule, DreamActivityState, DreamActivityTrigger,
} from './dream-activity-types.js';
export type {
  DreamActivityLive, DreamActivityLiveRun, DreamActivityLatestOccurrence, DreamActivityOutcome,
  DreamActivityResponse, DreamActivityRun, DreamActivitySchedule, DreamActivityState, DreamActivityTrigger,
} from './dream-activity-types.js';

/**
 * Durable per-attempt dream outcome. Records bounded metadata only (counts and
 * fixed reason strings) — never memory content — so the shared-root activity
 * directory stays safe behind the per-agent dashboard visibility check.
 */
export const dreamAttemptSchema = z.strictObject({
  version: z.literal(1),
  id: z.string().uuid(),
  agent: agentIdSchema,
  trigger: z.enum(['scheduled', 'manual']),
  scheduled_at: z.string().datetime().nullable(),
  started_at: z.string().datetime(),
  completed_at: z.string().datetime(),
  state: z.enum(['succeeded', 'failed', 'deferred']),
  attempts: z.number().int().nonnegative(),
  candidates: z.number().int().nonnegative(),
  applied: z.number().int().nonnegative(),
  degraded: z.number().int().nonnegative(),
  file_count: z.number().int().nonnegative(),
  run_id: z.string().uuid().nullable(),
  reason: z.string().max(512).nullable(),
});
export type DreamAttempt = z.infer<typeof dreamAttemptSchema>;

export interface DreamSchedulerStateLike {
  frequency: string; timezone: string; scheduled_at: string; local_key: string;
  started_at: string; completed_at: string | null; state: 'running' | DreamActivityOutcome;
}

/** Durable attempt records kept per agent (same retention pattern as AdminJobs). */
export const DREAM_ACTIVITY_LIMIT = 100;
/** Bounded run list served by the activity route. */
export const DREAM_ACTIVITY_RUN_LIMIT = 50;

export function dreamActivityPath(agent: string, id: string): string { return `.state/dream-activity/${agent}/${id}.md`; }

function readAttemptRecord(agent: string, path: string, bytes: string): DreamAttempt {
  const record = decodeRecord(bytes);
  if (record.agent !== agent || record.namespace !== 'dream-activity' || record.key !== path.slice(path.lastIndexOf('/') + 1, -3)) throw new MemoryError('storage', 'Dream activity records are corrupt');
  let attempt: DreamAttempt;
  try { attempt = dreamAttemptSchema.parse(record.value); } catch { throw new MemoryError('storage', 'Dream activity records are corrupt'); }
  if (attempt.agent !== agent || attempt.id !== record.key || path !== dreamActivityPath(agent, attempt.id)) throw new MemoryError('storage', 'Dream activity records are corrupt');
  return attempt;
}

const activityPrefix = (agent: string) => `.state/dream-activity/${agent}/`;
const byCompletion = (a: DreamAttempt, b: DreamAttempt) => b.completed_at.localeCompare(a.completed_at) || b.id.localeCompare(a.id);

export function readDreamAttempts(store: MarkdownStore, agent: string): DreamAttempt[] {
  const prefix = activityPrefix(agent);
  const found: DreamAttempt[] = [];
  for (const [path, bytes] of store.snapshot()) if (path.startsWith(prefix)) found.push(readAttemptRecord(agent, path, bytes));
  return found.sort(byCompletion);
}

/** Fixed, bounded max for a durable reason; long/verbose values are clipped, never stored raw. */
const REASON_MAX = 200;
/** Normalize a reason before it is persisted: collapse whitespace, trim, and bound its length. */
function sanitizeReason(reason: string | null): string | null {
  if (reason === null) return null;
  const cleaned = reason.replace(/\s+/g, ' ').trim();
  return cleaned.length > REASON_MAX ? cleaned.slice(0, REASON_MAX) : cleaned;
}

export async function writeDreamAttempt(store: MarkdownStore, input: DreamAttempt): Promise<void> {
  const attempt = dreamAttemptSchema.parse({ ...input, reason: sanitizeReason(input.reason) });
  const agent = attempt.agent;
  await store.mutate(snapshot => {
    const prefix = activityPrefix(agent);
    const existing: DreamAttempt[] = [];
    for (const [path, bytes] of snapshot) if (path.startsWith(prefix)) {
      // A corrupt existing record must not block a new outcome write; skip it from pruning
      // (the read path still surfaces the corruption loudly).
      try { existing.push(readAttemptRecord(agent, path, bytes)); } catch { /* skip corrupt record */ }
    }
    // Rewriting an existing id overwrites the record in place instead of ranking a duplicate.
    const changes = new Map<string, string | null>([[dreamActivityPath(agent, attempt.id), encodeRecord(agent, 'dream-activity', attempt.id, attempt)]]);
    const ranked = [...existing.filter(old => old.id !== attempt.id), attempt].sort(byCompletion);
    for (const old of ranked.slice(DREAM_ACTIVITY_LIMIT)) changes.set(dreamActivityPath(agent, old.id), null);
    return { changes, result: undefined };
  });
}

/**
 * Combine live runner state, the durable scheduler record, new attempt records
 * and legacy DreamManifests into the bounded activity response. Manifests
 * carry no outcome, so runs without a matching attempt record are reported
 * with state 'unknown' rather than assumed successful.
 */
export function buildDreamActivity(input: {
  store: MarkdownStore;
  agent: string;
  live?: DreamActivityLive | null;
  scheduler?: DreamSchedulerStateLike | null;
  /** Current configured schedule (agent override + global fallback); separate from the durable record. */
  configured?: { frequency: string | null; timezone: string | null } | null;
  limit?: number;
}): DreamActivityResponse {
  const { agent } = input;
  const manifests = new Map<string, DreamManifest>();
  for (const manifest of readDreamManifests(input.store, agent)) manifests.set(manifest.run_id, manifest);
  // Attempts are already newest-first: the first row for a run_id is authoritative, so
  // later rows with the same run_id are dropped instead of shown twice.
  const seenRunIds = new Set<string>();
  const runs: DreamActivityRun[] = [];
  for (const attempt of readDreamAttempts(input.store, agent)) {
    if (attempt.run_id) {
      if (seenRunIds.has(attempt.run_id)) continue;
      seenRunIds.add(attempt.run_id);
    }
    const manifest = attempt.run_id ? manifests.get(attempt.run_id) : undefined;
    runs.push({
      id: attempt.id,
      trigger: attempt.trigger,
      scheduled_at: attempt.scheduled_at,
      started_at: attempt.started_at,
      completed_at: attempt.completed_at,
      state: attempt.state,
      attempts: attempt.attempts,
      candidates: manifest?.candidates ?? attempt.candidates,
      applied: manifest?.applied ?? attempt.applied,
      degraded: manifest?.degraded ?? attempt.degraded,
      file_count: manifest ? manifest.files.length : attempt.file_count,
      local_date: manifest?.local_date ?? null,
      run_id: attempt.run_id,
      reason: attempt.reason,
    });
  }
  for (const manifest of manifests.values()) {
    if (seenRunIds.has(manifest.run_id)) continue;
    runs.push({
      id: manifest.run_id,
      trigger: manifest.trigger,
      scheduled_at: manifest.scheduled_at,
      started_at: manifest.started_at,
      completed_at: manifest.completed_at,
      state: 'unknown',
      attempts: null,
      candidates: manifest.candidates,
      applied: manifest.applied,
      degraded: manifest.degraded,
      file_count: manifest.files.length,
      local_date: manifest.local_date,
      run_id: manifest.run_id,
      reason: null,
    });
  }
  runs.sort((a, b) => b.completed_at.localeCompare(a.completed_at) || b.id.localeCompare(a.id));
  const live = input.live ?? null;
  const scheduler = input.scheduler ?? null;
  return {
    agent_id: agent,
    schedule: { enabled: live?.enabled ?? false, running: live?.running ?? false, queued: live?.queued ?? false, frequency: input.configured?.frequency ?? null, timezone: input.configured?.timezone ?? null },
    last_run: live?.last_run ?? null,
    latest_occurrence: scheduler ? { trigger: 'scheduled', scheduled_at: scheduler.scheduled_at, local_key: scheduler.local_key, started_at: scheduler.started_at, completed_at: scheduler.completed_at, state: scheduler.state, frequency: scheduler.frequency, timezone: scheduler.timezone } : null,
    runs: runs.slice(0, Math.max(1, Math.min(input.limit ?? DREAM_ACTIVITY_RUN_LIMIT, DREAM_ACTIVITY_LIMIT))),
  };
}
