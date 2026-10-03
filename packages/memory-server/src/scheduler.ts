import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import { MarkdownStore, MemoryError, decodeRecord, encodeRecord } from '@oripoto/memory-core';
import type { DreamRunResult } from './dreaming.js';

const formatters = new Map<string, Intl.DateTimeFormat>();
function wallClock(date: Date, timezone: string): number {
  let formatter = formatters.get(timezone);
  if (!formatter) { formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); formatters.set(timezone, formatter); }
  const parts = formatter.formatToParts(date);
  const number = (type: string) => Number(parts.find(part => part.type === type)!.value);
  return Date.UTC(number('year'), number('month') - 1, number('day'), number('hour'), number('minute'));
}

/** Resolve local cron time independently of the cron library's DST gap policy. */
function occurrenceUtc(local: number, timezone: string): number {
  const offsets = new Set<number>();
  for (let hour = -36; hour <= 36; hour += 6) {
    const utc = local + hour * 3600000;
    offsets.add(wallClock(new Date(utc), timezone) - utc);
  }
  const guesses = [...offsets].map(offset => local - offset).sort((a, b) => a - b);
  const exact = guesses.filter(utc => wallClock(new Date(utc), timezone) === local);
  if (exact.length) return exact[0]!; // Repeated time: first occurrence only.
  // Skipped time: first valid minute following the gap, not the same minute
  // in the following hour (the common cron library behavior).
  for (let utc = guesses[0]!; utc <= guesses.at(-1)!; utc += 60000) {
    if (wallClock(new Date(utc), timezone) >= local) return utc;
  }
  throw new Error('Cannot resolve scheduled local time');
}

export function latestOccurrence(frequency: string, timezone: string, now: Date) {
  const localNow = wallClock(now, timezone);
  // During a repeated hour, a later wall time may already have happened.
  let upperWall = localNow;
  for (let hour = -36; hour <= 36; hour += 6) upperWall = Math.max(upperWall, wallClock(new Date(now.getTime() + hour * 3600000), timezone) - hour * 3600000);
  const cron = CronExpressionParser.parse(frequency, { tz: 'UTC', currentDate: upperWall + 1 });
  for (;;) {
    const local = cron.prev().getTime(); const utc = occurrenceUtc(local, timezone);
    if (utc <= now.getTime()) return { scheduled_at: new Date(utc).toISOString(), local_key: new Date(local).toISOString().slice(0, 16) };
  }
}

const stateSchema = z.strictObject({
  frequency: z.string(), timezone: z.string(), scheduled_at: z.string().datetime(), local_key: z.string(),
  started_at: z.string().datetime(), completed_at: z.string().datetime().nullable(),
  state: z.enum(['running', 'succeeded', 'failed', 'deferred']),
});
export type DreamSchedulerState = z.infer<typeof stateSchema>;

/** Read-only access to the durable per-agent scheduler record; null when absent or malformed. */
export function readDreamSchedulerState(store: MarkdownStore, agent: string): DreamSchedulerState | null {
  const bytes = store.read(`agents/${agent}/.state/scheduler.md`);
  if (!bytes) return null;
  // A corrupt or mismatched envelope must degrade to "no record", never throw into the activity route.
  try {
    const record = decodeRecord(bytes);
    if (record.agent !== agent || record.namespace !== 'scheduler' || record.key !== 'dreaming') return null;
    return stateSchema.parse(record.value);
  } catch { return null; }
}

export class DreamScheduler {
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  private stopping = false;
  private lastError: string | null = null;
  constructor(private options: {
    store: MarkdownStore; frequency: string; timezone: string; agents: Record<string, { timezone?: string }>;
    run: (agent: string, context: { trigger: 'scheduled'; scheduledAt: string }) => Promise<DreamRunResult>;
    beforeSweep?: () => Promise<void>; afterSweep?: () => Promise<void>; onError?: () => void;
  }) {}
  status() { return { running: this.ticking !== undefined, last_error: this.lastError }; }
  private read(agent: string) {
    const bytes = this.options.store.read(`agents/${agent}/.state/scheduler.md`); if (!bytes) return;
    const record = decodeRecord(bytes);
    if (record.agent !== agent || record.namespace !== 'scheduler' || record.key !== 'dreaming') throw new MemoryError('storage', 'Scheduler identity mismatch');
    return stateSchema.parse(record.value);
  }
  tick(now = new Date()): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.ticking) return this.ticking;
    const task = this.sweep(now).then(() => { this.lastError = null; }).catch(error => { this.lastError = 'Dream scheduler failed'; this.options.onError?.(); throw error; }).finally(() => { this.ticking = undefined; });
    this.ticking = task; return task;
  }
  private async sweep(now: Date) {
    const due = Object.keys(this.options.agents).sort().map(agent => {
      const timezone = this.options.agents[agent]!.timezone ?? this.options.timezone;
      const occurrence = latestOccurrence(this.options.frequency, timezone, now); const prior = this.read(agent);
      return { agent, timezone, occurrence, needed: !(prior?.frequency === this.options.frequency && prior.timezone === timezone && prior.completed_at && prior.scheduled_at >= occurrence.scheduled_at) };
    }).filter(value => value.needed);
    if (!due.length) return;
    await this.options.beforeSweep?.();
    for (const { agent, timezone, occurrence } of due) {
      if (this.stopping) return;
      const state: z.infer<typeof stateSchema> = { ...occurrence, frequency: this.options.frequency, timezone, started_at: new Date().toISOString(), completed_at: null, state: 'running' };
      const path = `agents/${agent}/.state/scheduler.md`;
      const write = () => this.options.store.mutate(() => ({ changes: new Map([[path, encodeRecord(agent, 'scheduler', 'dreaming', state)]]), result: undefined }));
      await write();
      try { state.state = (await this.options.run(agent, { trigger: 'scheduled', scheduledAt: occurrence.scheduled_at })).state; } catch { state.state = 'failed'; }
      // Shutdown leaves the occurrence unfinished for recovery on next startup.
      if (this.stopping) return;
      state.completed_at = new Date().toISOString(); await write();
    }
    await this.options.afterSweep?.();
  }
  start() {
    if (this.timer || this.stopping) return;
    const tick = () => { void this.tick().catch(() => {}); };
    this.timer = setInterval(tick, 60000); this.timer.unref(); tick();
  }
  stop() { this.stopping = true; if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  async settled() { await this.ticking?.catch(() => {}); }
}
