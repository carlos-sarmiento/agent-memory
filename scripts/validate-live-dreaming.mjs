import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { MarkdownStore, NoteRepository, DreamWorkspace, encodeRecord } from '../packages/memory-core/dist/index.js';
import { recordShortTermRecalls } from '../packages/memory-core/dist/upstream/short-term-promotion-record.js';
import { serviceConfigSchema } from '../packages/memory-server/dist/config.js';
import { latestOccurrence } from '../packages/memory-server/dist/scheduler.js';
import { GatewayCompletion } from '../packages/memory-server/dist/completion.js';
import { startService } from '../packages/memory-server/dist/service.js';
const require = createRequire(new URL('../packages/memory-server/package.json', import.meta.url));
const provider = require('yaml').parse(await readFile(process.argv[2], 'utf8')).gateway;
const root = await mkdtemp(join(tmpdir(), 'memory-live-dreaming-'));
const repository = join(root, 'repository'), cache = join(root, 'cache');
const token = randomBytes(32).toString('hex'), adminToken = randomBytes(32).toString('hex');
let service;
let providerSuccesses = 0;
const originalComplete = GatewayCompletion.prototype.complete;
GatewayCompletion.prototype.complete = async function(...args) { const result = await originalComplete.apply(this, args); providerSuccesses++; return result; };
const evidence = { source: 'live-provider', recorded_at: new Date().toISOString(), endpoint: provider.base_url, model: 'MainModel', seed: 'Original recall algorithm; three distinct queries on each of three days' };
try {
  const store = await MarkdownStore.open(repository); const notes = new NoteRepository(store);
  try {
    const text = 'Move orchard backups to S3 Glacier.';
    const note = await notes.write('validation', { operation: 'create', content: text, tags: ['project-orchard'] }, 'seed', { sessionKind: 'interactive' });
    await notes.write('foreign', { operation: 'create', content: 'Foreign namespace must remain unchanged.' }, 'foreign', { sessionKind: 'interactive' });
    const scratch = await DreamWorkspace.create({ store, scratchRoot: join(root, 'seed-scratch'), agent: 'validation' });
    try {
      const line = (await readFile(join(scratch.root, note.path), 'utf8')).split('\n').findIndex(value => value === text) + 1;
      assert(line > 0);
      for (let day = 0; day < 3; day++) for (const query of ['orchard archive', 'backup retention', 'Glacier storage']) await recordShortTermRecalls({ workspaceDir: scratch.root, query, nowMs: Date.now() - day * 86400000, results: [{ path: note.path, startLine: line, endLine: line, score: 1, snippet: text, source: 'memory', provenance: { originClass: 'agent', sessionKind: 'interactive', observedAt: Date.now() - 3 * 86400000 } }] });
      await scratch.commit();
    } finally { await scratch.close(); }
    // Scheduling is tested separately. Mark the current occurrence complete so
    // startup catch-up cannot launch an independent foreign-agent sweep.
    const scheduled = { ...latestOccurrence('0 0 1 1 *', 'UTC', new Date()), frequency: '0 0 1 1 *', timezone: 'UTC', started_at: new Date().toISOString(), completed_at: new Date().toISOString(), state: 'succeeded' };
    await store.mutate(() => ({ changes: new Map(['validation', 'foreign'].map(agent => [`agents/${agent}/.state/scheduler.md`, encodeRecord(agent, 'scheduler', 'dreaming', scheduled)])), result: undefined }));
  } finally { await store.close(); }
  const config = serviceConfigSchema.parse({ repository_root: repository, cache_root: cache, agents: { validation: { token_file: '/unused', dream_model: 'MainModel' }, foreign: { token_file: '/unused' } }, admin: { token_file: '/unused' }, inference: { base_url: provider.base_url, token_file: '/unused', model: 'MainModel' }, embeddings: { enabled: true, base_url: provider.base_url, token_file: '/unused', model: 'Qwen/Qwen3-Embedding-8B' }, dreaming: { timezone: 'UTC', frequency: '0 0 1 1 *', upstream: { phases: { light: { enabled: true }, rem: { enabled: true }, deep: { enabled: true } } } }, git: { push: false } });
  // In-process production service uses OS-selected ports for this isolated test.
  config.bind.port = 0; config.bind.host = '127.0.0.1'; config.admin.port = 0;
  service = await startService({ config, agents: { validation: { token, timezone: 'UTC', dream_model: 'MainModel' }, foreign: { token: randomBytes(32).toString('hex'), timezone: 'UTC' } }, adminToken, inferenceToken: provider.bearer_token, embeddingToken: provider.bearer_token });
  const foreign = [...service.store.snapshot()].filter(([path]) => path.startsWith('agents/foreign/'));
  const admin = `http://127.0.0.1:${service.admin.address().port}`;
  async function call(path, body) {
    const response = await fetch(admin + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert(response.ok, `Admin ${path}: HTTP ${response.status}`); return response.json();
  }
  async function dream() {
    const job = await call('/admin/dream', { agent: 'validation' });
    for (let i = 0; i < 360; i++) {
      const state = await call('/admin/jobs/' + job.job_id);
      if (state.state === 'succeeded') return state.result;
      assert.notEqual(state.state, 'failed', JSON.stringify(state));
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw Error('Live dream job deadline');
  }
  evidence.first = await dream(); assert.equal(evidence.first.state, 'succeeded'); assert(evidence.first.applied > 0, JSON.stringify(evidence.first));
  const memory = service.notes.read('validation', 'MEMORY.md');
  assert(memory.body.includes('Glacier')); assert(memory.metadata.tags.includes('project-orchard'));
  const diary = service.notes.read('validation', 'DREAMS.md'); assert(diary.body.trim());
  assert(providerSuccesses > 0, 'No successful live inference during promotion');
  evidence.successful_completions = providerSuccesses;
  evidence.memory = memory.body; evidence.diary = diary.body;
  assert.deepEqual([...service.store.snapshot()].filter(([path]) => path.startsWith('agents/foreign/')), foreign);
  evidence.replay = await dream(); assert.equal(evidence.replay.applied, 0);
  const response = await fetch(`http://127.0.0.1:${service.http.address().port}/v1/search`, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'idempotency-key': 'live-semantic' }, body: JSON.stringify({ query: 'orchard archives', tags: ['project-orchard'], min_score: 0 }) });
  assert(response.ok); const result = await response.json(); assert.equal(result.mode, 'hybrid'); assert(result.matches.length > 0);
  evidence.search = { mode: result.mode, matches: result.matches.length };
  if (process.argv[3]) await writeFile(process.argv[3], JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ dreaming: 'passed', applied: evidence.first.applied, replay_applied: evidence.replay.applied, search: evidence.search }));
} finally { GatewayCompletion.prototype.complete = originalComplete; await service?.close(); await rm(root, { recursive: true, force: true }); }
