import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { agentId } from '@oripoto/memory-client';
import { MarkdownStore, MemoryError, decodeRecord, encodeRecord, importMarkdown, importOpenClaw, type NoteRepository } from '@oripoto/memory-core';

// The dashboard human who requested a job: principal human:<subject> plus display-only name.
const requestedBySchema = z.strictObject({ principal: z.string().regex(/^human:[\x21-\x7e]{1,2048}$/), name: z.string().max(256).nullable() });
export type JobRequester = z.infer<typeof requestedBySchema>;
const jobSchema = z.strictObject({ id: z.string().uuid(), operation: z.enum(['reindex', 'dream', 'snapshot', 'import']), target: agentId.optional(), state: z.enum(['queued', 'running', 'succeeded', 'failed']), created_at: z.string().datetime(), completed_at: z.string().datetime().nullable(), result: z.unknown().optional(), error: z.string().optional(), requested_by: requestedBySchema.optional() });
type Job = z.infer<typeof jobSchema>;
export class AdminJobs {
  private tail: Promise<unknown> = Promise.resolve();
  private stopping = false;
  constructor(private store: MarkdownStore) {}
  private jobs(snapshot = this.store.snapshot()) {
    return [...snapshot].filter(([path]) => path.startsWith('.state/admin-jobs/')).map(([path, bytes]) => {
      const record = decodeRecord(bytes); const job = jobSchema.parse(record.value);
      if (record.agent !== '@service' || record.namespace !== 'admin-job' || record.key !== job.id || path !== `.state/admin-jobs/${job.id}.md`) throw new MemoryError('storage', 'Admin job identity mismatch');
      return job;
    });
  }
  private async save(job: Job) {
    await this.store.mutate(snapshot => {
      if (!snapshot.has(`.state/admin-jobs/${job.id}.md`) && this.jobs(snapshot).filter(value => !value.completed_at).length >= 100) throw new MemoryError('saturated', 'Admin queue is full');
      const completed = this.jobs(snapshot).filter(value => value.id !== job.id && value.completed_at).sort((a, b) => a.completed_at!.localeCompare(b.completed_at!) || a.id.localeCompare(b.id));
      const changes = new Map<string, string | null>([[`.state/admin-jobs/${job.id}.md`, encodeRecord('@service', 'admin-job', job.id, job)]]);
      const excess = Math.max(0, completed.length + (job.completed_at ? 1 : 0) - 100);
      for (const old of completed.slice(0, excess)) changes.set(`.state/admin-jobs/${old.id}.md`, null);
      return { changes, result: undefined };
    });
  }
  async recover() { for (const job of this.jobs()) if (!job.completed_at) await this.save({ ...job, state: 'failed', completed_at: new Date().toISOString(), error: 'Operation interrupted by service restart' }); }
  list(limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new MemoryError('validation', 'Invalid admin job limit');
    return this.jobs().sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)).slice(0, limit);
  }
  get(id: string) { const job = this.jobs().find(job => job.id === id); if (!job) throw new MemoryError('not_found', 'Unknown admin job'); return job; }
  /** True when any retained job (full window, not a capped list) is queued for operation+target. */
  hasQueued(operation: Job['operation'], target: string): boolean {
    return this.jobs().some(job => job.operation === operation && job.state === 'queued' && job.target === target);
  }
  private schedule(job: Job, work: () => Promise<unknown>) {
    this.tail = this.tail.catch(() => {}).then(async () => {
      if (this.stopping) return;
      job.state = 'running'; await this.save(job);
      try {
        job.result = await work(); job.state = 'succeeded';
        if (job.operation === 'dream' && job.result && typeof job.result === 'object') {
          const outcome = job.result as { state?: unknown; reason?: unknown };
          if (outcome.state === 'failed' || outcome.state === 'deferred') {
            job.state = 'failed';
            job.error = typeof outcome.reason === 'string' ? outcome.reason : 'Dream did not complete';
          }
        }
      } catch (error) { job.state = 'failed'; job.error = error instanceof MemoryError ? `${error.code}: ${error.message}` : 'Admin operation failed'; }
      job.completed_at = new Date().toISOString(); await this.save(job);
    });
    // Keep a handled chain even if canonical storage fails during job completion.
    void this.tail.catch(() => {});
  }
  async enqueue(operation: Job['operation'], work: () => Promise<unknown>, target?: string, requestedBy?: JobRequester) {
    if (this.stopping) throw new MemoryError('not_ready', 'Admin jobs are stopping');
    if (this.jobs().filter(job => !job.completed_at).length >= 100) throw new MemoryError('saturated', 'Admin queue is full');
    const job: Job = { id: randomUUID(), operation, ...(target ? { target: agentId.parse(target) } : {}), state: 'queued', created_at: new Date().toISOString(), completed_at: null, ...(requestedBy ? { requested_by: requestedBySchema.parse(requestedBy) } : {}) };
    await this.save(job);
    this.schedule(job, work);
    return { job_id: job.id };
  }
  async enqueueIdempotentDream(caller: string, target: string, key: string, work: () => Promise<unknown>) {
    if (this.stopping) throw new MemoryError('not_ready', 'Admin jobs are stopping');
    if (!key || key.length > 256) throw new MemoryError('validation', 'Dream request id required (1–256 characters)');
    const digest = createHash('sha256').update(JSON.stringify([caller, key])).digest('hex');
    const path = `.state/dream-requests/${digest}.md`;
    const receiptSchema = z.strictObject({ caller: agentId, target: agentId, job_id: z.string().uuid() });
    const job: Job = { id: randomUUID(), operation: 'dream', target, state: 'queued', created_at: new Date().toISOString(), completed_at: null };
    const outcome = await this.store.mutate(snapshot => {
      const existing = snapshot.get(path);
      if (existing) {
        const record = decodeRecord(existing);
        if (record.agent !== '@service' || record.namespace !== 'dream-request' || record.key !== digest) throw new MemoryError('storage', 'Dream request identity mismatch');
        const receipt = receiptSchema.parse(record.value);
        if (receipt.caller !== caller || receipt.target !== target) throw new MemoryError('conflict', 'Dream request id reused for a different target');
        return { changes: new Map<string, string | null>(), result: { job_id: receipt.job_id, created: false } };
      }
      if (this.jobs(snapshot).filter(value => !value.completed_at).length >= 100) throw new MemoryError('saturated', 'Admin queue is full');
      const receipt = { caller, target, job_id: job.id };
      return { changes: new Map<string, string | null>([
        [path, encodeRecord('@service', 'dream-request', digest, receipt)],
        [`.state/admin-jobs/${job.id}.md`, encodeRecord('@service', 'admin-job', job.id, job)],
      ]), result: { job_id: job.id, created: true } };
    });
    if (outcome.created) this.schedule(job, work);
    return { job_id: outcome.job_id };
  }
  stop() { this.stopping = true; }
  async settled() { await this.tail.catch(() => {}); }
}

export function createAdminServer(options: {
  token: string; agents: string[]; jobs: AdminJobs; notes: NoteRepository; ready: () => boolean;
  status: () => unknown; reindex: () => Promise<unknown>; dream: (agent: string) => Promise<unknown>; snapshot: () => Promise<unknown>;
}) {
  const digest = (value: string) => createHash('sha256').update(value).digest(); const expected = digest(options.token);
  const own = (agent: string) => { if (!options.agents.includes(agent)) throw new MemoryError('validation', 'Unknown admin agent'); return agent; };
  const server = createServer((request, response) => {
    const send = (status: number, value: unknown) => { if (response.destroyed) return; response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)); };
    void (async () => {
      const auth = request.headers.authorization ?? '';
      if (!timingSafeEqual(expected, digest(auth.startsWith('Bearer ') ? auth.slice(7) : ''))) throw new MemoryError('authentication', 'Invalid admin credential');
      const url = new URL(request.url ?? '/', 'http://admin.local'); if (url.search) throw new MemoryError('validation', 'Query parameters are not supported');
      if (request.method === 'GET' && url.pathname === '/admin/status') { send(200, options.status()); return; }
      const job = /^\/admin\/jobs\/([a-f0-9-]{36})$/.exec(url.pathname);
      if (request.method === 'GET' && job) { send(200, options.jobs.get(job[1]!)); return; }
      if (!options.ready()) throw new MemoryError('not_ready', 'Memory service is not ready');
      if (request.method !== 'POST' || !request.headers['content-type']?.startsWith('application/json')) throw new MemoryError('validation', 'Admin mutations require JSON POST');
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const part of request) { const chunk = Buffer.from(part); bytes += chunk.length; if (bytes > 65536) throw new MemoryError('too_large', 'Admin request exceeds 64 KiB'); chunks.push(chunk); }
      let value: unknown; try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw new MemoryError('validation', 'Invalid admin JSON'); }
      let result: unknown;
      if (url.pathname === '/admin/get') {
        const input = z.strictObject({ agent: agentId, path: z.string().min(1) }).parse(value);
        const note = options.notes.read(own(input.agent), input.path); send(200, { agent_id: input.agent, path: input.path, content: note.content, revision: note.revision }); return;
      } else if (url.pathname === '/admin/dream') {
        const input = z.strictObject({ agent: agentId }).parse(value); own(input.agent); result = await options.jobs.enqueue('dream', () => options.dream(input.agent), input.agent);
      } else if (url.pathname === '/admin/import') {
        const input = z.strictObject({ agent: agentId, source: z.string().min(1), trust_owner: z.boolean().default(false) }).parse(value); own(input.agent);
        result = await options.jobs.enqueue('import', () => importMarkdown(options.notes, input.agent, input.source, input.trust_owner));
      } else if (url.pathname === '/admin/migrate-openclaw') {
        const input = z.strictObject({ agent: agentId, source: z.string().min(1), apply: z.boolean().default(false), preserve_conflicts: z.boolean().default(false), expected_manifest: z.string().regex(/^[a-f0-9]{64}$/).optional() }).parse(value);
        own(input.agent);
        const work = () => importOpenClaw(options.notes, input.agent, input.source, { apply: input.apply, preserveConflicts: input.preserve_conflicts, ...(input.expected_manifest ? { expectedManifest: input.expected_manifest } : {}) });
        if (!input.apply) { send(200, await work()); return; }
        result = await options.jobs.enqueue('import', work);
      } else if (url.pathname === '/admin/reindex') { z.strictObject({}).parse(value); result = await options.jobs.enqueue('reindex', options.reindex); }
      else if (url.pathname === '/admin/snapshot') { z.strictObject({}).parse(value); result = await options.jobs.enqueue('snapshot', options.snapshot); }
      else throw new MemoryError('not_found', 'Unknown admin route');
      send(202, result);
    })().catch(error => {
      if (error instanceof z.ZodError) send(400, { error: { code: 'validation', message: 'Invalid admin request' } });
      else if (error instanceof MemoryError) send(error.status, { error: { code: error.code, message: error.message } });
      else send(500, { error: { code: 'storage', message: 'Admin operation failed' } });
    });
  });
  server.headersTimeout = 10000; server.requestTimeout = 30000;
  return server;
}
