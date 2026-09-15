import { mkdtemp, rm, readFile, readdir, writeFile, symlink, cp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownStore } from '../../src/storage/store.js';
import { decodeRecord, encodeRecord, sha256 } from '../../src/storage/markdown.js';
const roots: string[] = []; const stores: MarkdownStore[] = [];
async function temporary() { const root = await mkdtemp(join(tmpdir(), 'memory-storage-')); roots.push(root); return root; }
async function open(root: string) { const store = await MarkdownStore.open(root); stores.push(store); return store; }
afterEach(async () => { for (const store of stores.splice(0)) await store.close(); for (const root of roots.splice(0)) { await rm(root, { recursive: true, force: true }); await rm(`${root}.memory-lock`, { recursive: true, force: true }); } });

describe('durable store (synthetic service fixtures)', () => {
  it('serializes writes and exposes complete generations only', async () => {
    const root = await temporary(); const store = await open(root);
    await store.mutate(() => ({ changes: new Map([['agents/a/MEMORY.md', 'old']]), result: undefined }));
    const previous = store.snapshot();
    expect(store.snapshot()).toBe(previous);
    expect(() => (previous as Map<string, string>).set('agents/a/MEMORY.md', 'tampered')).toThrow(TypeError);
    await store.mutate(() => ({ changes: new Map([['agents/a/MEMORY.md', 'new'], ['agents/a/DREAMS.md', 'diary']]), result: undefined }));
    expect(store.snapshot()).not.toBe(previous);
    expect(previous.get('agents/a/MEMORY.md')).toBe('old');
    expect(previous.has('agents/a/DREAMS.md')).toBe(false);
    const second = store.snapshot();
    await store.mutate(() => ({ changes: new Map([['agents/a/MEMORY.md', null], ['agents/a/DREAMS.md', 'revised']]), result: undefined }));
    expect(new Map(previous)).toEqual(new Map([['agents/a/MEMORY.md', 'old']]));
    expect(new Map(second)).toEqual(new Map([['agents/a/MEMORY.md', 'new'], ['agents/a/DREAMS.md', 'diary']]));
    expect(new Map(store.snapshot())).toEqual(new Map([['agents/a/DREAMS.md', 'revised']]));
    expect(store.read('agents/a/DREAMS.md')).toBe('revised');
    expect(await readdir(join(root, '.transactions'))).toEqual([]);
  });
  it('keeps 100 concurrent revision-checked appends without losing updates', async () => {
    const store = await open(await temporary()); const path = 'agents/a/memory/2026-09-06.md';
    await store.mutate(() => ({ changes: new Map([[path, '']]), result: null }));
    let conflicts = 0;
    await Promise.all(Array.from({ length: 100 }, async (_, id) => {
      for (;;) {
        const before = store.read(path)!; const revision = sha256(before);
        try {
          await store.mutate(snapshot => {
            if (sha256(snapshot.get(path)!) !== revision) { conflicts++; throw new Error('stale revision'); }
            return { changes: new Map([[path, `${before}${id}\n`]]), result: null };
          }); break;
        } catch (error) { if ((error as Error).message !== 'stale revision') throw error; }
      }
    }));
    expect(conflicts).toBeGreaterThan(0);
    const lines = store.read(path)!.trim().split('\n');
    expect(lines).toHaveLength(100); expect(new Set(lines).size).toBe(100);
  });
  it('does not hold the writer barrier during refresh or publish a stale scan', async () => {
    let loaded!: () => void; const scanned = new Promise<void>(resolve => { loaded = resolve; });
    let resume!: () => void; const paused = new Promise<void>(resolve => { resume = resolve; });
    const root = await temporary(); const store = await MarkdownStore.open(root, { onBoundary: async boundary => {
      if (boundary === 'refresh-loaded') { loaded(); await paused; }
    } }); stores.push(store);
    const path = 'agents/a/MEMORY.md'; await store.mutate(() => ({ changes: new Map([[path, 'old']]), result: null }));
    const refresh = store.refresh(); await scanned;
    await store.mutate(() => ({ changes: new Map([[path, 'new']]), result: null }));
    resume(); await refresh;
    expect(store.read(path)).toBe('new');
  });
  it('persists idempotent outcomes and rejects body collisions after relocation', async () => {
    const root = await temporary(); const store = await open(root); let writes = 0;
    const build = () => { writes++; return { changes: new Map([['agents/a/MEMORY.md', 'saved']]), result: { revision: 'v1' } }; };
    expect(await store.idempotent('a', 'request-1', { text: 'saved' }, build)).toEqual({ revision: 'v1' });
    expect(await store.idempotent('a', 'request-1', { text: 'saved' }, build)).toEqual({ revision: 'v1' });
    await store.close();
    const destination = await temporary(); await cp(root, destination, { recursive: true }); const restored = await open(destination);
    expect(await restored.idempotent('a', 'request-1', { text: 'saved' }, build)).toEqual({ revision: 'v1' });
    expect(writes).toBe(1);
    await expect(restored.idempotent('a', 'request-1', { text: 'other' }, build)).rejects.toMatchObject({ code: 'conflict' });
  });
  it('rejects a second writer and filesystem escape attempts', async () => {
    const root = await temporary(); const store = await open(root); const outside = await temporary();
    await expect(MarkdownStore.open(root)).rejects.toMatchObject({ code: 'ELOCKED' });
    for (const path of ['../outside.md', '/outside.md', 'agents/a/../b/x.md', 'agents\\a\\x.md', '.git/config']) await expect(store.mutate(() => ({ changes: new Map([[path, 'x']]), result: null }))).rejects.toMatchObject({ code: 'forbidden' });
    await store.mutate(() => ({ changes: new Map([['agents/a/MEMORY.md', 'ok']]), result: null }));
    await symlink(outside, join(root, 'agents', 'b'));
    await expect(store.mutate(() => ({ changes: new Map([['agents/b/MEMORY.md', 'escape']]), result: null }))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await readdir(outside)).toEqual([]);
  });
  it('rejects dreaming diffs when a new source arrives or the target is foreign', async () => {
    const store = await open(await temporary()); const initial = store.snapshot();
    await store.mutate(() => ({ changes: new Map([['agents/a/MEMORY.md', 'new']]), result: null }));
    await expect(store.commitAgentSnapshot('a', initial, new Map())).rejects.toMatchObject({ code: 'conflict' });
    await expect(store.commitAgentSnapshot('a', store.snapshot(), new Map([['agents/b/MEMORY.md', 'foreign']]))).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('does not overwrite an unexplained third version during recovery', async () => {
    const root = await temporary(); const store = await MarkdownStore.open(root, { onBoundary: at => { if (at === 'prepared') throw new Error('crash'); } });
    await expect(store.mutate(() => ({ changes: new Map([['agents/a/MEMORY.md', 'new']]), result: null }))).rejects.toMatchObject({ code: 'storage' });
    await store.close();
    const journal = (await readdir(join(root, '.transactions')))[0]!;
    const record = decodeRecord(await readFile(join(root, '.transactions', journal), 'utf8'));
    const transaction = record.value as { changes: Array<{ old_hash: string | null }> };
    transaction.changes[0]!.old_hash = sha256('unexplained old content');
    await writeFile(join(root, '.transactions', journal), encodeRecord(record.agent, record.namespace, record.key, transaction));
    await expect(MarkdownStore.open(root)).rejects.toThrow('Unexplained preimage');
  });
  it('can retire one journal path while rolling forward the remaining changes', async () => {
    const root = await temporary();
    const store = await MarkdownStore.open(root, { onBoundary: (at, index) => {
      if (at === 'installed' && index === 0) throw new Error('crash');
    } });
    await expect(store.mutate(() => ({ changes: new Map([
      ['agents/a/.state/records/session-export-cursor/cursor.md', 'retired'],
      ['agents/a/MEMORY.md', 'retained'],
    ]), result: null }))).rejects.toMatchObject({ code: 'storage' });
    await store.close();
    await rm(join(root, 'agents/a/.state/records/session-export-cursor'), { recursive: true, force: true });
    const recovered = await MarkdownStore.open(root, {
      ignoreRecoveryChange: path => path.includes('/.state/records/session-export-cursor/'),
    });
    stores.push(recovered);
    expect(recovered.read('agents/a/MEMORY.md')).toBe('retained');
    expect(recovered.read('agents/a/.state/records/session-export-cursor/cursor.md')).toBeUndefined();
    expect(await readdir(join(root, '.transactions'))).toEqual([]);
  });
  it.each([['prepared', 0], ['installed', 0], ['installed', 1], ['installed', 2]] as const)('rolls forward after SIGKILL at %s:%i', async (boundary, index) => {
    const root = await temporary();
    const child = spawn(process.execPath, ['--import', 'tsx', 'packages/memory-core/tests/fixtures/crash-writer.ts', root, boundary, String(index)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = ''; child.stderr.on('data', data => { errors += String(data); });
    const [code, signal] = await once(child, 'exit');
    expect({ code, signal }, errors).toEqual({ code: null, signal: 'SIGKILL' });
    // The dead process's lease expires; no process is running during this wait.
    const lease = await stat(`${root}.memory-lock`);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, lease.mtimeMs + 2100 - Date.now())));
    const store = await MarkdownStore.open(root, { lease: { stale: 2000, update: 1000 } }); stores.push(store);
    expect(store.read('agents/a/MEMORY.md')).toBe('new curated memory\n');
    expect(store.read('agents/a/memory/2026-09-06.md')).toBe('new daily memory\n');
    expect(await store.idempotent('a', 'crash-write', { operation: 'append' }, () => { throw new Error('must not repeat'); })).toEqual({ saved: true });
    expect(await readdir(join(root, '.transactions'))).toEqual([]);
  }, 15000);
});
