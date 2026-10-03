import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DreamWorkspace, MemoryError, MarkdownStore, withDreamSessionCorpus,
  withConsolidationSources, runShortTermDreamingPromotionIfTriggered,
  resolveMemoryDeepDreamingConfig, MEMORY_DREAMING_SYSTEM_EVENT_TEXT,
} from '@oripoto/memory-core';
import type { AgentsViewSource } from './agentsview.js';
import { consolidateSavedFacts } from './personal-dream.js';
import type { CompletionRequest } from './completion.js';
import { createDreamManifest, encodeDreamManifest, manifestPath, type DreamManifest } from './dream-history.js';
import { writeDreamAttempt } from './dream-activity.js';

export interface DreamRunnerOptions {
  store: MarkdownStore; history: Pick<AgentsViewSource, 'load'>; scratchRoot: string;
  agents: Record<string, { timezone?: string; dream_model?: string; source?: 'notes' }>;
  upstream: Record<string, unknown>;
  complete: (request: CompletionRequest, signal: AbortSignal) => Promise<{ text: string }>;
  logger: { info(message: string): void; warn(message: string): void; error(message: string): void };
  git?: { checkpoint: () => Promise<unknown>; commitDream: (manifest: DreamManifest) => Promise<unknown>; push: () => Promise<void> };
  /** Inject shorter clocks for cancellation/race tests. */
  deadlineMs?: number; conflictDelayMs?: number;
}
export interface DreamRunResult { agent: string; state: 'succeeded' | 'failed' | 'deferred'; attempts: number; candidates: number; applied: number; degraded: number; run_id?: string; reason?: string }

/** One service-wide queue; inference never holds the canonical writer barrier. */
export class DreamRunner {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly shutdown = new AbortController();
  private readonly pending = new Map<string, Promise<DreamRunResult>>();
  private readonly results = new Map<string, DreamRunResult>();
  private active?: string;
  constructor(private readonly options: DreamRunnerOptions) {}
  status(agent: string) { return { enabled: Object.hasOwn(this.options.agents, agent), running: this.active === agent, queued: this.pending.has(agent) && this.active !== agent, last_run: this.results.get(agent) ?? null }; }
  run(agent: string, context: { trigger?: 'scheduled' | 'manual'; scheduledAt?: string } = {}): Promise<DreamRunResult> {
    if (!Object.hasOwn(this.options.agents, agent)) return Promise.reject(new MemoryError('validation', 'Unknown dream agent'));
    if (this.shutdown.signal.aborted) return Promise.reject(new MemoryError('not_ready', 'Dream runner is stopping'));
    const previous = this.pending.get(agent); if (previous) return previous;
    const running = this.tail.then(() => this.attempts(agent, context));
    this.pending.set(agent, running);
    this.tail = running.catch(() => {}).finally(() => { this.pending.delete(agent); });
    return running;
  }
  private async attempts(agent: string, context: { trigger?: 'scheduled' | 'manual'; scheduledAt?: string }): Promise<DreamRunResult> {
    this.shutdown.signal.throwIfAborted(); this.active = agent;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(this.options.deadlineMs ?? 300000)]);
    const startedAt = new Date(); const recordId = randomUUID();
    let manifestRunId: string | null = null; let manifestFileCount = 0;
    const result: DreamRunResult = { agent, state: 'deferred', attempts: 0, candidates: 0, applied: 0, degraded: 0 };
    try {
      // A personal fact bucket has no conversation identity or machine history.
      const sessions = this.options.agents[agent]?.source === 'notes' ? [] : await this.options.history.load(agent, new Date(), signal);
      for (let attempt = 1; attempt <= 3; attempt++) {
        signal.throwIfAborted(); result.attempts = attempt;
        const snapshot = this.options.store.snapshot(); const now = new Date();
        const scratch = await DreamWorkspace.create({ store: this.options.store, agent, scratchRoot: this.options.scratchRoot, expected: snapshot, now });
        try {
          const owner = this.options.agents[agent]!;
          const pluginConfig = { dreaming: { ...this.options.upstream, enabled: true, ...(owner.timezone ? { timezone: owner.timezone } : {}) } };
          const sweep = await withDreamSessionCorpus(scratch.root, sessions, () =>
            withConsolidationSources(async () => owner.source === 'notes' ? consolidateSavedFacts({ workspace: scratch, nowMs: now.getTime(), timezone: owner.timezone, model: owner.dream_model, logger: this.options.logger, subagent: { complete: request => this.options.complete(request, signal) } }) : runShortTermDreamingPromotionIfTriggered({
              agentId: agent, workspaceDir: scratch.root, nowMs: now.getTime(), cleanedBody: MEMORY_DREAMING_SYSTEM_EVENT_TEXT, trigger: 'cron',
              pluginConfig, config: resolveMemoryDeepDreamingConfig({ pluginConfig }), cfg: {}, logger: this.options.logger,
              subagent: { complete: request => this.options.complete(request, signal) },
            })),
          );
          signal.throwIfAborted();
          if (owner.source === 'notes' && sweep.result?.failed) throw new MemoryError('storage', 'Saved-fact consolidation failed; scratch discarded');
          const changes = await scratch.changes(sweep.plans);
          signal.throwIfAborted();
          const candidates = sweep.result?.candidates ?? 0; const applied = sweep.result?.applied ?? 0; const degraded = sweep.result?.degraded ?? 0;
          const manifest = createDreamManifest({
            agent, trigger: context.trigger ?? 'manual', scheduledAt: context.scheduledAt, startedAt: now, completedAt: new Date(),
            timezone: owner.timezone ?? 'UTC', candidates, applied, degraded,
            expected: snapshot, changes,
          });
          const committed = new Map(changes); committed.set(manifestPath(manifest), encodeDreamManifest(manifest));
          await this.options.store.commitAgentSnapshot(agent, snapshot, committed, signal, {
            beforeCommit: async () => { try { await this.options.git?.checkpoint(); } catch { this.options.logger.error('Memory Git checkpoint failed before dream'); } },
            afterCommit: async () => {
              try { await this.options.git?.commitDream(manifest); if ((context.trigger ?? 'manual') === 'manual') await this.options.git?.push(); }
              catch { this.options.logger.error('Memory Git dream commit failed'); }
            },
          });
          // Only claim the delta this attempt actually persisted; a conflicted or failed commit left nothing behind.
          manifestRunId = manifest.run_id; manifestFileCount = manifest.files.length;
          result.state = sweep.result?.failed ? 'failed' : 'succeeded';
          result.candidates = candidates; result.applied = applied; result.degraded = degraded; result.run_id = manifest.run_id;
          if (sweep.result?.failed) result.reason = 'Dream promotion failed';
          else if (sweep.result && 'reason' in sweep.result && sweep.result.reason) result.reason = sweep.result.reason;
          else if (sweep.result && 'deferred' in sweep.result && sweep.result.deferred > 0) result.reason = `${applied} saved facts consolidated; ${sweep.result.deferred} eligible facts remain for a later run`;
          else if (!manifest.files.length) result.reason = candidates === 0 ? 'No eligible memory candidates; no memory files changed' : 'No memory files changed; candidates did not produce a new consolidation';
          else delete result.reason;
          return result;
        } catch (error) {
          if (signal.aborted) throw error;
          if (!(error instanceof MemoryError) || error.code !== 'conflict') throw error;
          result.reason = 'Source generation changed during dreaming';
        } finally { await scratch.close(); }
        if (attempt < 3) await delay(this.options.conflictDelayMs ?? 60000, undefined, { signal });
      }
      return result;
    } catch {
      result.state = signal.aborted ? 'deferred' : 'failed';
      result.reason = signal.aborted ? 'Dream sweep cancelled or deadline exceeded' : 'Dream sweep failed';
      return result;
    } finally { this.results.set(agent, { ...result }); this.active = undefined; await this.recordAttempt(agent, context, startedAt, recordId, manifestRunId, manifestFileCount, result); }
  }
  /** Persist the completed attempt outcome; record failure never changes the run result. */
  private async recordAttempt(agent: string, context: { trigger?: 'scheduled' | 'manual'; scheduledAt?: string }, startedAt: Date, recordId: string, runId: string | null, fileCount: number, result: DreamRunResult): Promise<void> {
    try {
      await writeDreamAttempt(this.options.store, {
        version: 1, id: recordId, agent, trigger: context.trigger ?? 'manual', scheduled_at: context.scheduledAt ?? null,
        started_at: startedAt.toISOString(), completed_at: new Date().toISOString(), state: result.state, attempts: result.attempts,
        candidates: result.candidates, applied: result.applied, degraded: result.degraded,
        file_count: runId ? fileCount : 0, run_id: runId, reason: result.reason ?? null,
      });
    } catch {
      // Fixed diagnostic: the activity store must never absorb record details or error text.
      this.options.logger.error(`Could not record dream activity for ${agent}`);
    }
  }
  async close() { this.shutdown.abort(); await this.tail; }
}
