import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MarkdownStore, NoteRepository, SearchIndex } from '../../dist/index.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
async function fixture(embeddings?: Parameters<typeof SearchIndex.open>[3], options?: Parameters<typeof SearchIndex.open>[4]) {
  const root = await mkdtemp(join(tmpdir(), 'memory-concurrent-'));
  const store = await MarkdownStore.open(join(root, 'repo'));
  const notes = new NoteRepository(store);
  await notes.write('a', { operation: 'create', content: 'orchard alpha apples', tags: ['alpha'] }, 'a');
  await notes.write('b', { operation: 'create', content: 'orchard beta pears', tags: ['beta'] }, 'b');
  const index = await SearchIndex.open(notes, ['a', 'b'], join(root, 'cache'), embeddings, options);
  await index.reindex();
  return { root, store, notes, index, async close() { await index.close(); await store.close(); await rm(root, { recursive: true, force: true }); } };
}

it('serves concurrent scoped snapshots while query embeddings, reindexing and recall persistence are blocked', async () => {
  const query = gate(), rebuild = gate(), recall = gate(), queryStarted = gate(), rebuildStarted = gate(), recallStarted = gate();
  let blockRebuild = false;
  const f = await fixture({ identity: 'fixed', async embed(texts) {
    if (texts.length === 1 && texts[0] === 'slow') { queryStarted.release(); await query.promise; }
    if (blockRebuild && texts.some(text => text.includes('orchard new source'))) { rebuildStarted.release(); await rebuild.promise; }
    return texts.map(() => [1, 1]);
  } });
  try {
    f.index.setRecallRecorder(async () => { recallStarted.release(); await recall.promise; return true; });
    const old = f.index.status().generation;
    const slow = f.index.search('a', { query: 'slow', min_score: 0 });
    await queryStarted.promise;
    const result = await f.index.search('a', { query: 'orchard', min_score: 0 }, undefined, 'recall');
    expect(result.recall_recorded).toBe(false);
    await recallStarted.promise;
    await expect(f.index.search('a', { query: 'different' }, undefined, 'recall')).rejects.toMatchObject({ code: 'conflict' });
    blockRebuild = true;
    await f.notes.write('a', { operation: 'create', content: 'orchard new source', tags: ['alpha'] }, 'new');
    const indexing = f.index.reindex();
    await rebuildStarted.promise;
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => f.index.search('a', {
      query: 'orchard', agents: [i % 2 ? 'a' : 'b'], tags: [i % 2 ? 'alpha' : 'beta'], min_score: 0,
    })));
    for (const [i, value] of results.entries()) {
      expect(value.generation).toBe(old);
      expect(value.matches).toHaveLength(1);
      expect(value.matches[0]!.agent_id).toBe(i % 2 ? 'a' : 'b');
      expect(value.matches[0]!.tags).toEqual([i % 2 ? 'alpha' : 'beta']);
    }
    rebuild.release(); query.release(); recall.release();
    await Promise.all([indexing, slow, f.index.flushRecalls()]);
    expect((await f.index.search('a', { query: 'orchard', min_score: 0 })).matches).toHaveLength(2);
  } finally { query.release(); rebuild.release(); recall.release(); await f.close(); }
}, 15000);

it('does not rescan canonical documents for warm reads or unrelated ingestion', async () => {
  const f = await fixture();
  try {
    const list = vi.spyOn(f.notes, 'list');
    await f.store.mutate(() => ({ changes: new Map([['agents/a/.state/ingestion.md', 'session event']]), result: undefined }));
    await Promise.all(Array.from({ length: 32 }, () => f.index.search('a', { query: 'orchard' })));
    expect(list).not.toHaveBeenCalled();
    list.mockRestore();
  } finally { await f.close(); }
});

it('bounds recall backlog and rejects excess search work without growing an unlimited queue', async () => {
  const held = gate();
  const f = await fixture();
  try {
    f.index.setRecallRecorder(async () => { await held.promise; return true; });
    for (let offset = 0; offset < 272; offset += 16) await Promise.all(Array.from({ length: 16 }, (_, i) =>
      f.index.search('a', { query: 'orchard', min_score: 0 }, undefined, `request-${offset + i}`)));
    expect(f.index.status()).toMatchObject({ recall_pending: 256, recall_dropped: 16 });
  } finally { held.release(); await f.index.flushRecalls(); await f.close(); }
});

it('keeps results coherent during repeated index publication', async () => {
  const f = await fixture();
  try {
    const writer = (async () => {
      for (let i = 0; i < 8; i++) {
        await f.notes.write('a', { operation: 'create', content: `orchard revision ${i}`, tags: ['alpha'] }, `write-${i}`);
        await f.index.reindex();
      }
    })();
    for (let wave = 0; wave < 8; wave++) {
      const results = await Promise.all(Array.from({ length: 16 }, () => f.index.search('b', { query: 'orchard', tags: ['beta'], min_score: 0 })));
      for (const result of results) { expect(result.matches).toHaveLength(1); expect(result.matches[0]!.agent_id).toBe('b'); }
    }
    await writer;
  } finally { await f.close(); }
}, 15000);

it('updates only changed chunks and preserves existing vectors across keyword acknowledgments', async () => {
  const calls: string[][] = [];
  const f = await fixture({ identity: 'fixed', async embed(texts) { calls.push([...texts]); return texts.map(() => [1, 1]); } });
  try {
    calls.length = 0;
    const old = f.index.status().generation;
    // This test adds an independent document; pathless creates now append to the current day's journal.
    const created = await f.notes.write('a', { operation: 'create', path: 'memory/2000-01-01.md', content: 'orchard incremental document' }, 'incremental', { indexAfterCommit: () => f.index.acknowledgeWrite() });
    expect(created.indexing).toBe('ready');
    expect(f.index.status().last_update).toEqual({ upserted: 1, removed: 0, full: false });
    expect(calls).toEqual([]);
    await f.index.reindex();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(calls[0]![0]).toContain('incremental document');
    expect(f.index.status().last_update).toEqual({ upserted: 1, removed: 0, full: false });
    expect(f.index.status().generation).not.toBe(old);
    calls.length = 0;
    await f.index.reindex();
    expect(calls).toEqual([]);
    await f.notes.delete('a', created.path, created.revision, 'delete');
    await f.index.reindex();
    expect(f.index.status().last_update).toEqual({ upserted: 0, removed: 1, full: false });
    expect(calls).toEqual([]);
    expect((await f.index.search('a', { query: 'orchard', min_score: 0 })).matches).toHaveLength(1);
  } finally { await f.close(); }
});

it('bounds admitted searches and propagates cancellation without blocking other callers', async () => {
  const held = gate(), started = gate();
  let count = 0;
  const f = await fixture({ identity: 'fixed', async embed(texts, signal) {
    if (texts[0] === 'held') {
      if (++count === 128) started.release();
      await held.promise;
      signal?.throwIfAborted();
    }
    return texts.map(() => [1, 1]);
  } });
  const controller = new AbortController();
  const reads = Array.from({ length: 128 }, () => f.index.search('a', { query: 'held' }, controller.signal));
  const settled = Promise.allSettled(reads);
  try {
    await started.promise;
    await expect(f.index.search('a', { query: 'orchard' })).rejects.toMatchObject({ code: 'saturated' });
    controller.abort(); held.release();
    expect((await settled).every(result => result.status === 'rejected')).toBe(true);
    expect((await f.index.search('a', { query: 'orchard', min_score: 0 })).matches).toHaveLength(1);
  } finally { held.release(); await settled; await f.close(); }
});

it('answers from keywords when the query embedding exceeds its budget, even if the provider ignores cancellation', async () => {
  const hung = gate();
  let seen: AbortSignal | undefined;
  const f = await fixture({ identity: 'fixed', async embed(texts, signal) {
    if (texts[0] === 'orchard') { seen = signal; await hung.promise; }
    return texts.map(() => [1, 1]);
  } }, { queryEmbeddingTimeoutMs: 50 });
  try {
    const started = Date.now();
    const result = await f.index.search('a', { query: 'orchard', min_score: 0 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.mode).toBe('keyword');
    expect(result.degradation).toBe('Query embedding exceeded 50 ms; keyword results only');
    expect(result.matches).toHaveLength(1);
    expect(seen?.aborted).toBe(true);
    // A caller's own cancellation still rejects rather than degrading.
    const controller = new AbortController(); controller.abort(new Error('caller cancelled'));
    await expect(f.index.search('a', { query: 'orchard' }, controller.signal)).rejects.toThrow('caller cancelled');
    // The slow query does not poison the index: the next fast query is hybrid.
    expect((await f.index.search('a', { query: 'pears', agents: ['b'], min_score: 0 })).mode).toBe('hybrid');
  } finally { hung.release(); await f.close(); }
});

it('rejects a non-positive query embedding budget', async () => {
  await expect(fixture(undefined, { queryEmbeddingTimeoutMs: 0 })).rejects.toMatchObject({ code: 'validation' });
});

it('parses only the affected documents and recovers when change history is exceeded',async()=>{
  const f=await fixture();
  try{
    const list=vi.spyOn(f.notes,'list');const read=vi.spyOn(f.notes,'read');
    const created=await f.notes.write('a',{operation:'create',content:'orchard changed document'},'changed');
    read.mockClear();await f.index.reindex();
    expect(list).not.toHaveBeenCalled();expect(read).toHaveBeenCalledTimes(1);expect(read.mock.calls[0]![1]).toBe(created.path);
    for(let i=0;i<65;i++)await f.notes.write('a',{operation:'create',content:`orchard history ${i}`},`history-${i}`);
    await f.index.reindex();expect(list).toHaveBeenCalled();
    list.mockRestore();read.mockRestore();
    expect((await f.index.search('a',{query:'orchard',limit:50,min_score:0})).matches).toHaveLength(50);
  }finally{await f.close();}
});
