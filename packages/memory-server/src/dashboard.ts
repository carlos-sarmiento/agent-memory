import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { agentId } from '@oripoto/memory-client';
import { MemoryError, type MarkdownStore, type NoteRepository } from '@oripoto/memory-core';
import type { AdminJobs } from './admin.js';
import { DEFAULT_OWNER_NAMESPACE } from './owner.js';
import { aggregateDailyDelta, readDreamManifests } from './dream-history.js';
import { buildDreamActivity, type DreamActivityLive } from './dream-activity.js';
import type { DreamSchedulerState } from './scheduler.js';
import { createOperatorVerifier, type Admission, type BrowserIdentityConfig, type Operator } from './browser-identity.js';
import { createCsrfTokens, type CsrfBinding, type CsrfTokens } from './csrf.js';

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
  /** Forward-auth gateway identity checks; absent admits nobody. */
  identity?: BrowserIdentityConfig;
  /** CSRF token issuer and verifier; defaults to one with a fresh in-memory key per dashboard instance. */
  csrf?: CsrfTokens;
  ownerDreaming?: boolean;
  /** Protected operator namespace; defaults to `owner`. */
  ownerNamespace?: string;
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

// Per dashboard instance: the identity verifier and the CSRF key, created once and kept only in memory.
const instances = new WeakMap<DashboardOptions, { verify: (request: IncomingMessage) => Admission; csrf: CsrfTokens }>();
function instance(options: DashboardOptions) {
  let value = instances.get(options);
  if (!value) { value = { verify: createOperatorVerifier(options.identity), csrf: options.csrf ?? createCsrfTokens() }; instances.set(options, value); }
  return value;
}
const CSRF_HEADER = 'x-csrf-token';
/** The CSRF binding for an admitted operator: dashboard origin and verified user. */
function csrfBinding(identity: BrowserIdentityConfig, operator: Operator): CsrfBinding {
  return { origin: `https://${identity.host}`, subject: operator.subject };
}
function denied(response: ServerResponse, status: 401 | 403, code: string, message: string) {
  json(response, status, { error: { code, message, retryable: false } });
}

/** Browser writes must come from the dashboard's own HTTPS origin; cross-site Fetch Metadata is rejected when supplied. */
function assertSameOrigin(request: IncomingMessage, identity: BrowserIdentityConfig) {
  const origin = request.headersDistinct.origin; const site = request.headersDistinct['sec-fetch-site'];
  if (origin?.length !== 1 || origin[0] !== `https://${identity.host}`) throw new MemoryError('forbidden', 'UI actions require a same-origin request');
  if (site !== undefined && (site.length !== 1 || site[0] !== 'same-origin')) throw new MemoryError('forbidden', 'UI actions require a same-origin request');
}

function decodeAgent(segment: string): string {
  try { return decodeURIComponent(segment); }
  catch { throw new MemoryError('validation', 'Invalid agent path'); }
}

export async function handleDashboard(request: IncomingMessage, response: ServerResponse, url: URL, options: DashboardOptions) {
  // Every dashboard route, including the shell, requires an admitted operator, checked on each request.
  const { verify, csrf } = instance(options);
  const admission = verify(request);
  if (admission.kind === 'unauthenticated') { denied(response, 401, 'authentication_required', 'Operator identity must come from the forward-auth gateway through the trusted proxy'); return; }
  if (admission.kind === 'not_allowed') { denied(response, 403, 'group_not_allowed', 'This account is not in a group allowed to use the Shared Memory dashboard'); return; }
  const { operator } = admission; const identity = options.identity!;
  const OWNER = options.ownerNamespace ?? DEFAULT_OWNER_NAMESPACE;
  // Browser API reads accept only same-origin or user-initiated Fetch Metadata; the shell stays navigable from links.
  if (url.pathname.startsWith('/ui/api/')) {
    const site = request.headersDistinct['sec-fetch-site'];
    if (site !== undefined && (site.length !== 1 || !['same-origin', 'none'].includes(site[0]!))) throw new MemoryError('forbidden', 'Cross-site dashboard API requests are not allowed');
  }
  // Admitted operators may see the owner namespace; other namespaces must be registered.
  const assertVisibleAgent = (agent: string) => {
    if (agent !== OWNER && !options.agents().includes(agent)) throw new MemoryError('validation', 'Unknown dashboard agent');
  };
  if (url.pathname === '/ui') { response.writeHead(308, { location: '/ui/', 'cache-control': 'no-store' }); response.end(); return; }
  if (request.method === 'GET' && url.pathname === '/ui/') { send(response, 200, 'text/html', html); return; }
  if (request.method === 'GET' && url.pathname === '/ui/assets/dashboard.css') { send(response, 200, 'text/css', asset('dashboard.css')); return; }
  if (request.method === 'GET' && url.pathname === '/ui/assets/dashboard.js') { send(response, 200, 'text/javascript', asset('dashboard.js')); return; }
  if (request.method === 'GET' && url.pathname === '/ui/api/status') {
    const agents = [...new Set(options.agents().filter(agent => agent !== OWNER)), OWNER];
    json(response, 200, { ...options.status(), agents, owner_namespace: OWNER, viewer: { principal: operator.principal, name: operator.name }, ingestion: { source: 'history-server', stores_conversations: false }, transcripts_url: options.transcriptsUrl ?? null }); return;
  }
  // Issue a write token bound to this origin and user; the UI fetches a fresh one before each mutation.
  if (request.method === 'GET' && url.pathname === '/ui/api/csrf') { json(response, 200, csrf.issue(csrfBinding(identity, operator))); return; }
  // A selected namespace lists global jobs and only its own dream jobs (legacy jobs by their result agent).
  if (request.method === 'GET' && url.pathname === '/ui/api/jobs') {
    const requestedAgent = url.searchParams.get('agent');
    const selectedAgent = requestedAgent === null ? null : decodeAgent(requestedAgent);
    if (selectedAgent !== null) assertVisibleAgent(selectedAgent);
    const jobs = options.jobs.list(100).filter(job => {
      if (selectedAgent === null || job.operation !== 'dream') return true;
      const legacyAgent = job.result && typeof job.result === 'object' ? (job.result as { agent?: unknown }).agent : undefined;
      return (job.target ?? legacyAgent) === selectedAgent;
    }).slice(0, 50);
    json(response, 200, { jobs }); return;
  }
  const job = /^\/ui\/api\/jobs\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (request.method === 'GET' && job) {
    json(response, 200, options.jobs.get(job[1]!)); return;
  }
  const list = /^\/ui\/api\/agents\/([^/]+)\/notes$/.exec(url.pathname);
  if (request.method === 'GET' && list) {
    const agent = decodeAgent(list[1]!); assertVisibleAgent(agent);
    const result = options.notes.list(agent); json(response, 200, { agent_id: agent, notes: result.documents.map(note => ({ path: note.path, id: note.metadata.id, tags: note.metadata.tags, updated_at: note.metadata.updated_at, lines: note.content.split('\n').length })), diagnostics: result.diagnostics }); return;
  }
  const note = /^\/ui\/api\/agents\/([^/]+)\/notes\/([^/]+)$/.exec(url.pathname);
  if (request.method === 'GET' && note) {
    const agent = decodeAgent(note[1]!); assertVisibleAgent(agent);
    const document = options.notes.read(agent, decodePath(note[2]!)); json(response, 200, { agent_id: agent, path: document.path, content: document.content, revision: document.revision, tags: document.metadata.tags }); return;
  }
  const changes = /^\/ui\/api\/agents\/([^/]+)\/changes(?:\/(\d{4}-\d{2}-\d{2}))?$/.exec(url.pathname);
  if (request.method === 'GET' && changes) {
    const agent = decodeAgent(changes[1]!); assertVisibleAgent(agent);
    const requested = changes[2] ?? null;
    const manifests = readDreamManifests(options.store, agent); const dates = [...new Set(manifests.map(value => value.local_date))].sort().reverse(); const date = requested ?? dates[0] ?? null;
    const runs = date ? manifests.filter(value => value.local_date === date) : [];
    json(response, 200, { agent_id: agent, date, dates, runs: runs.map(({ files, ...run }) => ({ ...run, file_count: files.length })), files: aggregateDailyDelta(runs) }); return;
  }
  const activity = /^\/ui\/api\/agents\/([^/]+)\/activity$/.exec(url.pathname);
  if (request.method === 'GET' && activity) {
    const agent = decodeAgent(activity[1]!); assertVisibleAgent(agent);
    const status = options.dreamStatus?.(agent) ?? null;
    // Queued means waiting on the runner queue or on a queued admin dream job for this agent.
    const queued = status?.queued === true || options.jobs.hasQueued('dream', agent);
    const live: DreamActivityLive | null = status ? { enabled: status.enabled, running: status.running, queued, last_run: status.last_run ? { state: status.last_run.state, attempts: status.last_run.attempts, candidates: status.last_run.candidates, applied: status.last_run.applied, degraded: status.last_run.degraded, run_id: status.last_run.run_id ?? null, reason: status.last_run.reason ?? null } : null } : (queued ? { enabled: false, running: false, queued: true, last_run: null } : null);
    json(response, 200, buildDreamActivity({ store: options.store, agent, live, scheduler: options.schedulerState?.(agent) ?? null, configured: options.dreamSchedule?.(agent) ?? null })); return;
  }
  const dream = /^\/ui\/api\/agents\/([^/]+)\/dreams\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (request.method === 'GET' && dream) {
    const agent = decodeAgent(dream[1]!); assertVisibleAgent(agent);
    const manifest = readDreamManifests(options.store, agent).find(value => value.run_id === dream[2]); if (!manifest) throw new MemoryError('not_found', 'Dream run not found');
    json(response, 200, manifest); return;
  }
  if (url.pathname === '/ui/api/actions') {
    if (!options.ready()) throw new MemoryError('not_ready', 'Memory service is not ready');
    if (request.method !== 'POST') throw new MemoryError('validation', 'UI actions require POST');
    assertSameOrigin(request, identity);
    const tokens = request.headersDistinct[CSRF_HEADER];
    if (tokens?.length !== 1 || !csrf.verify(csrfBinding(identity, operator), tokens[0])) { denied(response, 403, 'csrf_token_invalid', 'Fetch a fresh CSRF token and send it in X-CSRF-Token'); return; }
    const input = await readMutation(request); let result: { job_id: string };
    const requestedBy = { principal: operator.principal, name: operator.name };
    if (input.operation === 'dream') { assertVisibleAgent(input.agent); if (input.agent === OWNER && !options.ownerDreaming) throw new MemoryError('not_ready', 'Owner namespace dashboard dreaming is not configured'); result = await options.jobs.enqueue('dream', () => options.dream(input.agent), input.agent, requestedBy); }
    else if (input.operation === 'reindex') result = await options.jobs.enqueue('reindex', options.reindex, undefined, requestedBy);
    else result = await options.jobs.enqueue('snapshot', options.snapshot, undefined, requestedBy);
    json(response, 202, result); return;
  }
  throw new MemoryError('not_found', 'Unknown dashboard route');
}
