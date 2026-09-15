import { setTimeout as delay } from 'node:timers/promises';
import {
  DreamWorkspace, MemoryError, MarkdownStore, withDreamSessionCorpus,
  withConsolidationSources, runShortTermDreamingPromotionIfTriggered,
  resolveMemoryDeepDreamingConfig, MEMORY_DREAMING_SYSTEM_EVENT_TEXT,
} from '@oripoto/memory-core';
import type { AgentsViewSource } from './agentsview.js';
import type { CompletionRequest } from './completion.js';

export interface DreamRunnerOptions {
  store: MarkdownStore; history: AgentsViewSource; scratchRoot: string;
  agents: Record<string, { timezone?: string; dream_model?: string }>;
  upstream: Record<string, unknown>;
  complete: (request: CompletionRequest, signal: AbortSignal) => Promise<{ text: string }>;
  logger: { info(message: string): void; warn(message: string): void; error(message: string): void };
  /** Inject shorter clocks for cancellation/race tests. */
  deadlineMs?: number; conflictDelayMs?: number;
}
export interface DreamRunResult { agent: string; state: 'succeeded' | 'failed' | 'deferred'; attempts: number; candidates: number; applied: number; degraded: number; reason?: string }

/** One service-wide queue; inference never holds the canonical writer barrier. */
export class DreamRunner {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly shutdown = new AbortController();
  private readonly pending = new Map<string, Promise<DreamRunResult>>();
  private readonly results = new Map<string, DreamRunResult>();
  private active?: string;
  constructor(private readonly options: DreamRunnerOptions) {}
  status(agent: string) { return { running: this.active === agent, queued: this.pending.has(agent) && this.active !== agent, last_run: this.results.get(agent) ?? null }; }
  run(agent: string): Promise<DreamRunResult> {
    if (!Object.hasOwn(this.options.agents, agent)) return Promise.reject(new MemoryError('validation', 'Unknown dream agent'));
    if (this.shutdown.signal.aborted) return Promise.reject(new MemoryError('not_ready', 'Dream runner is stopping'));
    const previous = this.pending.get(agent); if (previous) return previous;
    const running = this.tail.then(() => this.attempts(agent));
    this.pending.set(agent, running);
    this.tail = running.catch(() => {}).finally(() => { this.pending.delete(agent); });
    return running;
  }
  private async attempts(agent: string): Promise<DreamRunResult> {
    this.shutdown.signal.throwIfAborted(); this.active = agent;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(this.options.deadlineMs ?? 300000)]);
    const result: DreamRunResult = { agent, state: 'deferred', attempts: 0, candidates: 0, applied: 0, degraded: 0 };
    try {
      const sessions = await this.options.history.load(agent, new Date(), signal);
      for (let attempt = 1; attempt <= 3; attempt++) {
        signal.throwIfAborted(); result.attempts = attempt;
        const snapshot = this.options.store.snapshot(); const now = new Date();
        const scratch = await DreamWorkspace.create({ store: this.options.store, agent, scratchRoot: this.options.scratchRoot, expected: snapshot, now });
        try {
          const owner = this.options.agents[agent]!;
          const pluginConfig = { dreaming: { ...this.options.upstream, enabled: true, ...(owner.timezone ? { timezone: owner.timezone } : {}) } };
          const sweep = await withDreamSessionCorpus(scratch.root, sessions, () =>
            withConsolidationSources(() => runShortTermDreamingPromotionIfTriggered({
              agentId: agent, workspaceDir: scratch.root, nowMs: now.getTime(), cleanedBody: MEMORY_DREAMING_SYSTEM_EVENT_TEXT, trigger: 'cron',
              pluginConfig, config: resolveMemoryDeepDreamingConfig({ pluginConfig }), cfg: {}, logger: this.options.logger,
              subagent: { complete: request => this.options.complete(request, signal) },
            })),
          );
          signal.throwIfAborted();
          const changes = await scratch.changes(sweep.plans);
          signal.throwIfAborted();
          await this.options.store.commitAgentSnapshot(agent, snapshot, changes, signal);
          result.state = sweep.result?.failed ? 'failed' : 'succeeded';
          delete result.reason;
          result.candidates = sweep.result?.candidates ?? 0; result.applied = sweep.result?.applied ?? 0; result.degraded = sweep.result?.degraded ?? 0;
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
    } finally { this.results.set(agent, { ...result }); this.active = undefined; }
  }
  async close() { this.shutdown.abort(); await this.tail; }
}
