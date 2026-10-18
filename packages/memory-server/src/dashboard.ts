import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { lookup } from 'node:dns/promises';
import { z } from 'zod';
import { agentId } from '@oripoto/memory-client';
import { MemoryError, type MarkdownStore, type NoteRepository } from '@oripoto/memory-core';
import type { AdminJobs } from './admin.js';
import { CARLOS_AGENT_ID } from './carlos.js';
import { aggregateDailyDelta, readDreamManifests } from './dream-history.js';
import { buildDreamActivity, type DreamActivityLive } from './dream-activity.js';
import type { DreamSchedulerState } from './scheduler.js';

const mutationSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('dream'), agent: agentId }),
  z.strictObject({ operation: z.literal('reindex') }),
  z.strictObject({ operation: z.literal('snapshot') }),
]);
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#111112">
  <title>Shared Memory</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Ccircle cx='16' cy='16' r='14' fill='%23111112'/%3E%3Ccircle cx='16' cy='16' r='6' fill='%23f2f2f2'/%3E%3C/svg%3E">
  <link rel="stylesheet" href="/ui/assets/dashboard.css">
</head>
<body>
  <section id="root" aria-label="Shared Memory application"></section>
  <script type="module" src="/ui/assets/dashboard.js"></script>
</body>
</html>`;
const assetCache = new Map<string, string>();
function asset(name: string) {
  const cached = assetCache.get(name); if (cached !== undefined) return cached;
  let value: string | undefined;
  for (const url of [new URL(`./ui/${name}`, import.meta.url), new URL(`../dist/ui/${name}`, import.meta.url)]) {
    try { value = readFileSync(url, 'utf8'); break; } catch {}
  }
  if (value === undefined) throw new MemoryError('storage', 'Dashboard assets are not built');
  assetCache.set(name, value); return value;
}
function send(response: ServerResponse, status: number, type: string, content: string) {
  response.writeHead(status, {
    'content-type': `${type}; charset=utf-8`, 'cache-control': type === 'application/json' ? 'no-store' : 'private, max-age=300',
    'content-security-policy': "default-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  });
  response.end(content);
}
function json(response: ServerResponse, status: number, value: unknown) { send(response, status, 'application/json', JSON.stringify(value)); }
async function readMutation(request: IncomingMessage) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new MemoryError('validation', 'UI mutations require JSON POST');
  const chunks: Buffer[] = []; let size = 0;
  for await (const part of request) { const chunk = Buffer.from(part); size += chunk.length; if (size > 65536) throw new MemoryError('too_large', 'UI request exceeds 64 KiB'); chunks.push(chunk); }
  if (!size) throw new MemoryError('validation', 'JSON body required');
  try { return mutationSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
  catch (error) { if (error instanceof z.ZodError) throw error; throw new MemoryError('validation', 'Invalid UI JSON'); }
}
function decodePath(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new MemoryError('validation', 'Invalid encoded note path');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'base64url')); }
  catch { throw new MemoryError('validation', 'Invalid encoded note path'); }
}

export interface DashboardOptions {
  agents: () => string[]; notes: NoteRepository; store: MarkdownStore; jobs: AdminJobs; ready: () => boolean; status: () => Record<string, unknown>;
  carlosOperator?: { email: string; trustedProxyHost: string };
  carlosDreaming?: boolean;
  /** Browser URL of the conversation history server, when one is configured. */
  transcriptsUrl?: string;
  reindex: () => Promise<unknown>; dream: (agent: string) => Promise<unknown>; snapshot: () => Promise<unknown>;
  /** Per-agent live dream status for the activity route; invoked only after the agent passes visibility checks. */
  dreamStatus?: (agent: string) => { enabled: boolean; running: boolean; queued: boolean; last_run: { state: 'succeeded' | 'failed' | 'deferred'; attempts: number; candidates: number; applied: number; degraded: number; run_id?: string | null; reason?: string | null } | null } | null;
  /** Per-agent durable scheduler record for the activity route; invoked only after the agent passes visibility checks. */
  schedulerState?: (agent: string) => DreamSchedulerState | null;
  /** Per-agent current configured dream schedule (agent override + global fallback); null when dreaming is unconfigured. */
  dreamSchedule?: (agent: string) => { frequency: string | null; timezone: string | null } | null;
}

async function isCarlosOperator(request: IncomingMessage, operator?: DashboardOptions['carlosOperator']): Promise<boolean> {
  if (!operator) return false;
  const claimedEmail = request.headers['x-forwarded-user'];
  const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '');
  if (typeof claimedEmail !== 'string' || claimedEmail.toLowerCase() !== operator.email.toLowerCase() || !peer) return false;
  try {
    // A forwarded identity is never authority by itself: only the actual proxy socket may supply it.
    const proxyAddresses = await lookup(operator.trustedProxyHost, { all: true });
    return proxyAddresses.some(({ address }) => address.replace(/^::ffff:/, '') === peer);
  } catch { return false; }
}

function decodeAgent(segment: string): string {
  try { return decodeURIComponent(segment); }
  catch { throw new MemoryError('validation', 'Invalid agent path'); }
}

export async function handleDashboard(request: IncomingMessage, response: ServerResponse, url: URL, options: DashboardOptions) {
  const assertVisibleAgent = async (agent: string) => {
    if (agent === CARLOS_AGENT_ID) {
      if (!await isCarlosOperator(request, options.carlosOperator)) throw new MemoryError('forbidden', 'Carlos operator access required');
    } else if (!options.agents().includes(agent)) throw new MemoryError('validation', 'Unknown dashboard agent');
  };
  if (url.pathname === '/ui') { response.writeHead(308, { location: '/ui/', 'cache-control': 'no-store' }); response.end(); return; }
  if (request.method === 'GET' && url.pathname === '/ui/') { send(response, 200, 'text/html', html); return; }
  if (request.method === 'GET' && url.pathname === '/ui/assets/dashboard.css') { send(response, 200, 'text/css', asset('dashboard.css')); return; }
  if (request.method === 'GET' && url.pathname === '/ui/assets/dashboard.js') { send(response, 200, 'text/javascript', asset('dashboard.js')); return; }
  if (request.method === 'GET' && url.pathname === '/ui/api/status') {
    const operator = await isCarlosOperator(request, options.carlosOperator);
    const status = options.status();
    const dreaming = status.dreaming as Record<string, unknown> | undefined;
    const reconciliation = status.reconciliation as { diagnostics?: Array<{ agent?: string; path?: string }>; last_error?: string | null } | undefined;
    if (!operator && dreaming) status.dreaming = Object.fromEntries(Object.entries(dreaming).filter(([agent]) => agent !== CARLOS_AGENT_ID));
    if (!operator && reconciliation) status.reconciliation = { ...reconciliation, last_error: null, diagnostics: reconciliation.diagnostics?.filter(value => value.agent !== CARLOS_AGENT_ID && typeof value.path === 'string' && !value.path.startsWith('agents/carlos/')) ?? [] };
    const agents = [...new Set(options.agents().filter(agent => agent !== CARLOS_AGENT_ID))];
    if (operator) agents.push(CARLOS_AGENT_ID);
    json(response, 200, { ...status, agents, ingestion: { source: 'history-server', stores_conversations: false }, transcripts_url: options.transcriptsUrl ?? null }); return;
  }
  // Legacy dream jobs lack a target; hide them from operators without `carlos` access.
  // New jobs disclose only their own non-Carlos namespace to other viewers.
  if (request.method === 'GET' && url.pathname === '/ui/api/jobs') {
    const operator = await isCarlosOperator(request, options.carlosOperator);
    const requestedAgent = url.searchParams.get('agent');
    const selectedAgent = requestedAgent === null ? null : decodeAgent(requestedAgent);
    if (selectedAgent !== null) await assertVisibleAgent(selectedAgent);
    const jobs = options.jobs.list(100).filter(job => {
      if (!operator && job.operation === 'dream' && (job.target === undefined || job.target === CARLOS_AGENT_ID)) return false;
      if (selectedAgent === null || job.operation !== 'dream') return true;
      const legacyAgent = job.result && typeof job.result === 'object' ? (job.result as { agent?: unknown }).agent : undefined;
      return (job.target ?? legacyAgent) === selectedAgent;
    }).slice(0, 50);
    json(response, 200, { jobs }); return;
  }
  const job = /^\/ui\/api\/jobs\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (request.method === 'GET' && job) {
    const result = options.jobs.get(job[1]!);
    if (result.operation === 'dream' && (result.target === undefined || result.target === CARLOS_AGENT_ID) && !await isCarlosOperator(request, options.carlosOperator)) throw new MemoryError('forbidden', 'Carlos operator access required');
    json(response, 200, result); return;
  }
  const list = /^\/ui\/api\/agents\/([^/]+)\/notes$/.exec(url.pathname);
  if (request.method === 'GET' && list) {
    const agent = decodeAgent(list[1]!); await assertVisibleAgent(agent);
    const result = options.notes.list(agent); json(response, 200, { agent_id: agent, notes: result.documents.map(note => ({ path: note.path, id: note.metadata.id, tags: note.metadata.tags, updated_at: note.metadata.updated_at, lines: note.content.split('\n').length })), diagnostics: result.diagnostics }); return;
  }
  const note = /^\/ui\/api\/agents\/([^/]+)\/notes\/([^/]+)$/.exec(url.pathname);
  if (request.method === 'GET' && note) {
    const agent = decodeAgent(note[1]!); await assertVisibleAgent(agent);
    const document = options.notes.read(agent, decodePath(note[2]!)); json(response, 200, { agent_id: agent, path: document.path, content: document.content, revision: document.revision, tags: document.metadata.tags }); return;
  }
  const changes = /^\/ui\/api\/agents\/([^/]+)\/changes(?:\/(\d{4}-\d{2}-\d{2}))?$/.exec(url.pathname);
  if (request.method === 'GET' && changes) {
    const agent = decodeAgent(changes[1]!); await assertVisibleAgent(agent);
    const requested = changes[2] ?? null;
    const manifests = readDreamManifests(options.store, agent); const dates = [...new Set(manifests.map(value => value.local_date))].sort().reverse(); const date = requested ?? dates[0] ?? null;
    const runs = date ? manifests.filter(value => value.local_date === date) : [];
    json(response, 200, { agent_id: agent, date, dates, runs: runs.map(({ files, ...run }) => ({ ...run, file_count: files.length })), files: aggregateDailyDelta(runs) }); return;
  }
  const activity = /^\/ui\/api\/agents\/([^/]+)\/activity$/.exec(url.pathname);
  if (request.method === 'GET' && activity) {
    const agent = decodeAgent(activity[1]!); await assertVisibleAgent(agent);
    const status = options.dreamStatus?.(agent) ?? null;
    // Queued means waiting on the runner queue or on a queued admin dream job for this agent.
    const queued = status?.queued === true || options.jobs.hasQueued('dream', agent);
    const live: DreamActivityLive | null = status ? { enabled: status.enabled, running: status.running, queued, last_run: status.last_run ? { state: status.last_run.state, attempts: status.last_run.attempts, candidates: status.last_run.candidates, applied: status.last_run.applied, degraded: status.last_run.degraded, run_id: status.last_run.run_id ?? null, reason: status.last_run.reason ?? null } : null } : (queued ? { enabled: false, running: false, queued: true, last_run: null } : null);
    json(response, 200, buildDreamActivity({ store: options.store, agent, live, scheduler: options.schedulerState?.(agent) ?? null, configured: options.dreamSchedule?.(agent) ?? null })); return;
  }
  const dream = /^\/ui\/api\/agents\/([^/]+)\/dreams\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (request.method === 'GET' && dream) {
    const agent = decodeAgent(dream[1]!); await assertVisibleAgent(agent);
    const manifest = readDreamManifests(options.store, agent).find(value => value.run_id === dream[2]); if (!manifest) throw new MemoryError('not_found', 'Dream run not found');
    json(response, 200, manifest); return;
  }
  if (url.pathname === '/ui/api/actions') {
    if (!options.ready()) throw new MemoryError('not_ready', 'Memory service is not ready');
    if (request.method !== 'POST') throw new MemoryError('validation', 'UI actions require POST');
    const input = await readMutation(request); let result: { job_id: string };
    if (input.operation === 'dream') { await assertVisibleAgent(input.agent); if (input.agent === CARLOS_AGENT_ID && !options.carlosDreaming) throw new MemoryError('not_ready', 'Carlos dashboard dreaming is not configured'); result = await options.jobs.enqueue('dream', () => options.dream(input.agent), input.agent); }
    else if (input.operation === 'reindex') result = await options.jobs.enqueue('reindex', options.reindex);
    else result = await options.jobs.enqueue('snapshot', options.snapshot);
    json(response, 202, result); return;
  }
  throw new MemoryError('not_found', 'Unknown dashboard route');
}
