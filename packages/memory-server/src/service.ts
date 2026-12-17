import { lstat, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { MarkdownStore, MemoryError, NoteRepository, SearchIndex, HttpEmbeddings, createSearchRecallRecorder } from '@oripoto/memory-core';
import { createNebartva, type NebartvaOptions } from './nebartva.js';
import { loadConfig, durationMs } from './config.js';
import { createMemoryHttpServer } from './http.js';
import { SessionRepository } from './sessions.js';
import { AdminJobs, createAdminServer } from './admin.js';
import { GatewayCompletion } from './completion.js';
import { DreamRunner } from './dreaming.js';
import { DreamScheduler, readDreamSchedulerState } from './scheduler.js';
import { GitSnapshots } from './git.js';
import { AgentsViewSource } from './agentsview.js';
import { isLegacyConversationPath, purgeConversationStorage } from './storage-migration.js';


async function listen(server: Server, port: number, host: string) {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
}
async function closeServer(server?: Server) {
  if (!server?.listening) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => { server.closeAllConnections(); resolve(); }, 10000);
    server.close(() => { clearTimeout(timer); resolve(); }); server.closeIdleConnections();
  });
}
/** `nebartvaTransport` is a test seam; production uses the package's default transport. */
export async function startService(loaded: Awaited<ReturnType<typeof loadConfig>> & { nebartvaTransport?: NebartvaOptions['transport'] }) {
  const { config, agents } = loaded;
  const OWNER = config.owner_namespace;
  // The owner namespace is a protected fact namespace, not an AgentsView conversation identity.
  if (config.nebartva && !agents[OWNER]) agents[OWNER] = { timezone: config.dreaming.timezone };
  const dreamAgents = { ...agents, ...(config.nebartva ? { [OWNER]: { ...agents[OWNER], source: 'notes' as const } } : {}) };
  await purgeConversationStorage(config.repository_root, Object.keys(agents));
  const store = await MarkdownStore.open(config.repository_root, { ignoreRecoveryChange: isLegacyConversationPath });
  const notes = new NoteRepository(store); const sessions = new SessionRepository(store);
  let index: SearchIndex | undefined; let snapshots: GitSnapshots | undefined;
  let runner: DreamRunner | undefined; let scheduler: DreamScheduler | undefined;
  let jobs: AdminJobs | undefined; let http: Server | undefined; let admin: Server | undefined;
  let reconcileTimer: NodeJS.Timeout | undefined; let reconciling: Promise<unknown> | undefined;
  let ready = false; let reconcileError: string | null = null; let closing: Promise<void> | undefined;
  const cancellation = new AbortController();
  const healthy = () => { if (!ready || !index?.status().ready) return false; try { void store.projectionVersion; return true; } catch { return false; } };
  const status = () => ({ ready: healthy(), index: index?.status() ?? null, dreaming: Object.fromEntries(Object.keys(agents).map(agent => [agent, runner?.status(agent) ?? { enabled: false }])), scheduler: scheduler?.status() ?? null, snapshots: snapshots?.status() ?? { enabled: false }, reconciliation: { last_error: reconcileError, diagnostics: [...store.diagnostics(), ...Object.keys(agents).flatMap(agent => notes.list(agent).diagnostics.map(value => ({ agent, ...value })))] } });
  const reconcile = () => {
    if (reconciling) return reconciling;
    const task = (async () => { await store.refresh(); await index!.reindex({ signal: cancellation.signal }); reconcileError = null; })()
      .catch(() => { reconcileError = 'Memory reconciliation failed'; }).finally(() => { reconciling = undefined; });
    reconciling = task; return task;
  };
  const close = () => {
    if (closing) return closing;
    ready = false; cancellation.abort(); if (reconcileTimer) clearInterval(reconcileTimer); scheduler?.stop(); jobs?.stop();
    closing = (async () => {
      await Promise.allSettled([runner?.close(), closeServer(http), closeServer(admin)]);
      await Promise.allSettled([scheduler?.settled(), jobs?.settled(), snapshots?.close(), reconciling]);
      await index?.close(); await store.close();
    })(); return closing;
  };
  try {
    const scratchRoot = join(config.cache_root, 'dream-scratch');
    await mkdir(config.cache_root, { recursive: true });
    try { if ((await lstat(scratchRoot)).isSymbolicLink()) throw new Error('Scratch root cannot be a symlink'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await rm(scratchRoot, { recursive: true, force: true }); await mkdir(scratchRoot, { recursive: true });
    if (config.git.enabled) { snapshots = new GitSnapshots(store, config.git, undefined, loaded.gitPrivateKey); await snapshots.initialize(); }
    const embeddings = config.embeddings.enabled ? new HttpEmbeddings({ baseUrl: config.embeddings.base_url!, token: loaded.embeddingToken!, model: config.embeddings.model!, cacheRoot: join(config.cache_root, 'embeddings') }) : undefined;
    index = await SearchIndex.open(notes, Object.keys(agents), config.cache_root, embeddings);
    index.setRecallRecorder(createSearchRecallRecorder({ store, scratchRoot, timezone: agent => agents[agent]?.timezone ?? 'UTC' }));
    // Provider availability never blocks readiness: establish the FTS projection first.
    await index.reindex({ keywordOnly: true });
    jobs = new AdminJobs(store); await jobs.recover();
    if (config.dreaming.enabled) {
      const inference = config.inference!;
      const completion = new GatewayCompletion({ baseUrl: inference.base_url, token: loaded.inferenceToken!, model: inference.model, contextWindow: inference.context_window, agents: dreamAgents });
      const agentsview = config.agentsview;
      const history = agentsview ? new AgentsViewSource({ baseUrl: agentsview.base_url, lookbackDays: agentsview.lookback / 86400000, token: loaded.historyToken, machines: Object.fromEntries(Object.entries(agents).filter(([id]) => !config.nebartva || id !== OWNER).map(([id, value]) => [id, value.agentsview_machine!])) }) : { load: async () => { throw new MemoryError('not_ready', 'Conversation dreaming requires AgentsView history'); } };
      runner = new DreamRunner({ store, history, scratchRoot, agents: dreamAgents, upstream: config.dreaming.upstream, git: snapshots, complete: (request, signal) => completion.complete(request, signal), logger: { info() {}, warn() {}, error() {} } });
      scheduler = new DreamScheduler({
        store, agents: dreamAgents, frequency: config.dreaming.frequency, timezone: config.dreaming.timezone,
        run: (agent, context) => runner!.run(agent, context),
        beforeSweep: snapshots ? async () => { try { await snapshots!.checkpoint(`Nightly checkpoint ${new Date().toISOString()}`); } catch {} await snapshots!.push(); } : undefined,
        afterSweep: snapshots ? () => snapshots!.push() : undefined,
      });
    }
    const reindex = async () => { await store.refresh(); return index!.reindex({ force: true, signal: cancellation.signal }); };
    const dream = async (agent: string) => { if (!runner) throw new Error('Dreaming disabled'); return runner.run(agent); };
    const snapshot = async () => { if (!snapshots) throw new Error('Git snapshots disabled'); return snapshots.snapshot(); };
    http = createMemoryHttpServer({ ownerNamespace: OWNER, nebartva: loaded.nebartva ? createNebartva(loaded.nebartva, { transport: loaded.nebartvaTransport }) : undefined, notes, index, agents, sessions, mcp: config.mcp, ready: healthy, jobs, dream: (target) => { if (!runner) throw new MemoryError('not_ready', 'Dreaming is not configured'); return runner.run(target); }, status: async agent => ({ agent_id: agent, ready: healthy(), index: index!.status(), dreaming: runner?.status(agent) ?? { enabled: false }, ingestion: { source: 'agentsview', stores_conversations: false }, snapshots: snapshots?.status() ?? { enabled: false } }),
      dashboard: { agents: () => Object.keys(agents), transcriptsUrl: config.agentsview?.base_url, ownerDreaming: Boolean(runner) && Boolean(config.nebartva), ownerNamespace: OWNER, identity: config.browser ? { host: config.browser.host, trustedProxyIps: config.browser.trusted_proxy_ips, allowedGroups: config.browser.allowed_groups, headers: config.browser.headers } : undefined, notes, store, jobs, ready: healthy, status, reindex, dream, snapshot,
      dreamStatus: agent => runner?.status(agent) ?? { enabled: false, running: false, queued: false, last_run: null },
      schedulerState: agent => readDreamSchedulerState(store, agent),
      dreamSchedule: agent => { const entry = (dreamAgents as Record<string, { timezone?: string }>)[agent]; return runner && entry ? { frequency: config.dreaming.frequency, timezone: entry.timezone ?? config.dreaming.timezone } : null; } },
    });
    admin = createAdminServer({ token: loaded.adminToken, agents: Object.keys(agents), jobs, notes, ready: healthy, status,
      reindex, dream, snapshot,
    });
    await listen(http, config.bind.port, config.bind.host); await listen(admin, config.admin.port, config.admin.host);
    ready = true;
    reconcileTimer = setInterval(() => { void reconcile(); }, durationMs(config.reconciliation.interval)); reconcileTimer.unref();
    scheduler?.start();
    if (embeddings) void index.reindex();
    return { http, admin, store, notes, index, jobs, status, close };
  } catch (error) { await close(); throw error; }
}
