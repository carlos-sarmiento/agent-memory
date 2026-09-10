// Synthetic repeatable benchmark; never connects to production or prints memories.
// Run after pnpm build. Override NOTES, DIMENSIONS, REQUESTS and CONCURRENCY.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MarkdownStore, NoteRepository, SearchIndex, renderMarkdown } from '../packages/memory-core/dist/index.js';
const count = Number(process.env.NOTES ?? 2084);
const dimensions = Number(process.env.DIMENSIONS ?? 4096);
const requests = Number(process.env.REQUESTS ?? 128);
const concurrency = Number(process.env.CONCURRENCY ?? 16);
const root = await mkdtemp(join(tmpdir(), 'memory-throughput-'));
const store = await MarkdownStore.open(join(root, 'repo'));
let index;
try {
  const agents = ['a', 'b', 'c', 'd'];
  const notes = new NoteRepository(store);
  const changes = new Map();
  for (let i = 0; i < count; i++) {
    const agent = agents[i % agents.length];
    changes.set(`agents/${agent}/memory/note-${i}.md`, renderMarkdown({ schema_version: 1, id: randomUUID(), agent_id: agent,
      tags: ['benchmark'], created_at: '2026-09-10T00:00:00.000Z', updated_at: '2026-09-10T00:00:00.000Z',
      provenance: { originClass: 'owner', sessionKind: 'interactive', observedAt: Date.now() } }, `Orchard infrastructure note ${i}. Backup storage and apple trees for ${agent}.`));
  }
  await store.mutate(() => ({ changes, result: undefined }));
  const vector = Array.from({ length: dimensions }, (_, i) => (i % 19 + 1) / 19);
  index = await SearchIndex.open(notes, agents, join(root, 'cache'), { identity: `synthetic-${dimensions}`, async embed(texts) { await delay(25); return texts.map(() => vector); } });
  await index.reindex();
  index.setRecallRecorder(async () => { await delay(100); return true; });
  for (const mixed of [false, true]) {
    let next = 0, errors = 0, writes = 0;
    const latencies = [];
    const started = performance.now();
    const writer = mixed ? (async () => {
      for (let i = 0; i < 8; i++) {
        await notes.write('a', { operation: 'create', content: `Orchard live incremental update ${i}` }, `write-${i}`, { indexAfterCommit: () => index.acknowledgeWrite() });
        await index.reindex(); writes++;
        await delay(50);
      }
    })() : Promise.resolve();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      for (;;) {
        const n = next++; if (n >= requests) return;
        const begin = performance.now();
        try {
          const result = await index.search(agents[n % 4], { query: `orchard backup ${n}`, limit: 5, min_score: 0 }, AbortSignal.timeout(10000), `benchmark-${mixed}-${n}`);
          if (!result.matches.length || result.matches.some(match => match.agent_id !== agents[n % 4])) throw new Error('Scope or result failure');
        } catch { errors++; }
        latencies.push(performance.now() - begin);
      }
    }));
    const elapsed = performance.now() - started;
    await writer;
    latencies.sort((a, b) => a - b);
    const percentile = p => Math.round(latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)]);
    console.log(JSON.stringify({ mode: mixed ? 'mixed' : 'read', notes: count, dimensions, concurrency, requests, writes, errors,
      requests_per_second: Math.round(requests / elapsed * 10000) / 10, p50_ms: percentile(.5), p95_ms: percentile(.95), p99_ms: percentile(.99),
      recall_pending: index.status().recall_pending, recall_dropped: index.status().recall_dropped, readers: index.status().reader_workers }));
  }
} finally { await index?.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
