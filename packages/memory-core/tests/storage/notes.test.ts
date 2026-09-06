import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import { MarkdownStore } from '../../src/storage/store.js';
import { NoteRepository, curatedEntries } from '../../src/storage/notes.js';
import { parseMarkdown, renderMarkdown } from '../../src/storage/markdown.js';
const roots: string[] = []; const stores: MarkdownStore[] = [];
async function repository() { const root = await mkdtemp(join(tmpdir(), 'memory-notes-')); roots.push(root); const store = await MarkdownStore.open(root); stores.push(store); return new NoteRepository(store); }
afterEach(async () => { for (const store of stores.splice(0)) await store.close(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const context = { now: new Date('2026-09-07T01:00:00Z'), timezone: 'America/Chicago', sessionKind: 'interactive' as const };
describe('note operations (synthetic API domain fixtures)', () => {
  it('creates a tagged note attributed to the caller and replays its exact receipt', async () => {
    const repo = await repository(); const request = { operation: 'create' as const, content: 'Use TypeScript.', tags: [' Project:ATLAS '] };
    const result = await repo.write('a', request, 'write-1', context);
    expect(result.path).toMatch(/^memory\/2026-09-06-[a-f0-9-]+\.md$/);
    expect(await repo.write('a', request, 'write-1', context)).toEqual(result);
    const document = repo.read('a', result.path); expect(document.metadata.tags).toEqual(['project:atlas']);
    expect(document.metadata.provenance).toEqual({ originClass: 'agent', sessionKind: 'interactive', observedAt: context.now.getTime() });
    expect(repo.list('a').documents).toHaveLength(1);
    expect(() => repo.read('b', result.path)).toThrow('does not exist');
  });
  it('protects actual note writes against 100 concurrent stale revisions', async () => {
    const repo = await repository(); const original = await repo.write('a', { operation: 'create', path: 'memory/2026-09-06.md', content: 'Start.' }, 'init', context); let conflicts = 0;
    await Promise.all(Array.from({ length: 100 }, async (_, index) => {
      for (let attempt = 0; ; attempt++) {
        const before = repo.read('a', original.path);
        try { await repo.write('a', { operation: 'append', path: original.path, content: String(index), expected_revision: before.revision }, `${index}:${attempt}`, context); break; }
        catch (error) { if ((error as { code?: string }).code !== 'conflict') throw error; conflicts++; }
      }
    }));
    const lines = repo.read('a', original.path).body.trim().split('\n');
    expect(lines).toHaveLength(101); expect(new Set(lines).size).toBe(101); expect(conflicts).toBeGreaterThan(0);
  }, 30000);
  it('preserves per-entry tags on append and includes sidecar changes in revisions', async () => {
    const repo = await repository();
    const a = await repo.write('a', { operation: 'create', path: 'MEMORY.md', content: '- Alpha.', tags: ['alpha'] }, 'a', context);
    const b = await repo.write('a', { operation: 'append', path: 'MEMORY.md', content: '- Beta.', tags: ['beta'], expected_revision: a.revision }, 'b', context);
    const doc = repo.read('a', 'MEMORY.md');
    expect(doc.content).toBe('- Alpha.\n- Beta.\n'); expect(doc.entries.map(entry => entry.tags)).toEqual([['alpha'], ['beta']]);
    const updated = await repo.write('a', { operation: 'replace', path: 'MEMORY.md', content: doc.content, tags: ['both'], expected_revision: b.revision }, 'c', context);
    expect(repo.read('a', 'MEMORY.md').content).toBe(doc.content); expect(updated.revision).not.toBe(b.revision);
    await expect(repo.write('a', { operation: 'replace', path: 'MEMORY.md', content: '', expected_revision: b.revision }, 'stale', context)).rejects.toMatchObject({ code: 'conflict' });
    await repo.write('a', { operation: 'replace', path: 'MEMORY.md', content: '', expected_revision: updated.revision }, 'clear', context);
    expect(repo.read('a', 'MEMORY.md').body).toBe('');
  });
  it('attaches promotion markers to the following entry and retains prose sections', () => {
    const entries = curatedEntries('# Memory\n\nProse fact.\n<!-- openclaw-memory-promotion:first -->\n- First fact.\n<!-- openclaw-memory-promotion:second -->\n- Second fact.\n');
    expect(entries).toHaveLength(3); expect(entries.map(entry => entry.key).slice(1)).toEqual(['first', 'second']);
    expect(entries[1]!.text).toBe('- First fact.'); expect(entries[2]!.text).toBe('- Second fact.');
  });
  it('rejects protected paths, date-only tags, and malformed stored attribution', async () => {
    const repo = await repository();
    for (const path of ['DREAMS.md', '../other.md', 'memory/.dreams/x.md', 'agents/b/MEMORY.md']) await expect(repo.write('a', { operation: 'create', path, content: 'no' }, path, context)).rejects.toThrow();
    await expect(repo.write('a', { operation: 'create', path: 'memory/2026-09-06.md', content: 'no', tags: ['x'] }, 'tags', context)).rejects.toMatchObject({ code: 'validation' });
    for (const date of ['2026-02-30', '2026-13-01', '2025-02-29']) await expect(repo.write('a', { operation: 'create', path: `memory/${date}.md`, content: 'no' }, date, context)).rejects.toMatchObject({ code: 'validation' });
    const note = await repo.write('a', { operation: 'create', content: 'ok' }, 'valid', context);
    const parsed = parseMarkdown(repo.read('a', note.path).content);
    await repo.store.mutate(() => ({ changes: new Map([[`agents/a/${note.path}`, renderMarkdown({ ...(parsed.metadata as object), agent_id: 'b' }, parsed.body)]]), result: null }));
    expect(repo.list('a').documents).toEqual([]); expect(repo.list('a').diagnostics[0]!.message).toContain('attribution');
  });
  it('preserves legacy uncertainty, excludes duplicate IDs, and bounds long gets', async () => {
    const repo = await repository();
    await repo.store.mutate(() => ({ changes: new Map([['agents/a/MEMORY.md', 'legacy fact']]), result: null }));
    expect(repo.read('a', 'MEMORY.md').metadata.provenance.originClass).toBe('untrusted');
    const note = await repo.write('a', { operation: 'create', content: '🌸'.repeat(20000) }, 'long', context);
    const doc = repo.read('a', note.path);
    const contentLine = doc.content.split('\n').findIndex(line => line.includes('🌸')) + 1;
    const read = repo.get('a', note.path, { from: contentLine }); expect(Array.from(read.text)).toHaveLength(16384); expect(read.line_truncated).toBe(true);
    await repo.store.mutate(() => ({ changes: new Map([['agents/a/memory/duplicate.md', doc.content]]), result: null }));
    expect(repo.list('a').diagnostics.filter(entry => entry.message.includes('Duplicate'))).toHaveLength(2);
  });
  it('evicts malformed source bytes and reports excluded links on reconciliation', async () => {
    const repo = await repository();
    const note = await repo.write('a', { operation: 'create', content: 'Previously searchable.' }, 'valid', context);
    await writeFile(join(repo.store.root, `agents/a/${note.path}`), Buffer.from([0xff, 0xfe]));
    await symlink('/etc/passwd', join(repo.store.root, 'agents/a/memory/link.md'));
    await repo.store.refresh();
    expect(repo.list('a').documents).toEqual([]);
    expect(repo.store.diagnostics()).toEqual(expect.arrayContaining([
      { path: `agents/a/${note.path}`, message: 'Invalid UTF-8 source excluded' },
      { path: 'agents/a/memory/link.md', message: 'Symbolic link excluded' },
    ]));
  });
  it('deletes a source with a tombstone while reporting separately curated references', async () => {
    const repo = await repository(); const note = await repo.write('a', { operation: 'create', content: 'fact' }, 'n', context);
    await repo.write('a', { operation: 'create', path: 'MEMORY.md', content: `- Fact. Source: ${note.path}#L1-L2` }, 'm', context);
    const result = await repo.delete('a', note.path, note.revision, 'delete');
    expect(result.dependent_references).toHaveLength(1); expect(repo.read('a', 'MEMORY.md').content).toContain('Fact.');
    expect(() => repo.read('a', note.path)).toThrow('does not exist');
    expect([...repo.store.snapshot().keys()].some(path => path.includes('note-tombstones'))).toBe(true);
    expect(await repo.delete('a', note.path, note.revision, 'delete')).toEqual(result);
  });
});
