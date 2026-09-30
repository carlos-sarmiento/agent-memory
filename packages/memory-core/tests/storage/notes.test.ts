import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import { MarkdownStore } from '../../src/storage/store.js';
import { NoteRepository, artifactEntries, curatedEntries } from '../../src/storage/notes.js';
import { decodeRecord, encodeRecord, parseMarkdown, renderMarkdown, sha256 } from '../../src/storage/markdown.js';
const roots: string[] = []; const stores: MarkdownStore[] = [];
async function repository() { const root = await mkdtemp(join(tmpdir(), 'memory-notes-')); roots.push(root); const store = await MarkdownStore.open(root); stores.push(store); return new NoteRepository(store); }
afterEach(async () => { for (const store of stores.splice(0)) await store.close(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const context = { now: new Date('2026-09-07T01:00:00Z'), timezone: 'America/Chicago', sessionKind: 'interactive' as const };
describe('note operations (synthetic API domain fixtures)', () => {
  it('creates a tagged note attributed to the caller and replays its exact receipt', async () => {
    const repo = await repository(); const request = { operation: 'create' as const, content: 'Use TypeScript.', tags: [' Project:ATLAS '] };
    const result = await repo.write('a', request, 'write-1', context);
    expect(result.path).toBe('memory/2026-09-06.md');
    expect(await repo.write('a', request, 'write-1', context)).toEqual(result);
    const document = repo.read('a', result.path); expect(document.metadata.tags).toEqual(['project:atlas']);
    expect(document.metadata.provenance).toEqual({ originClass: 'agent', sessionKind: 'interactive', observedAt: context.now.getTime() });
    expect(document.entryArtifact).toBe(true);
    expect(document.entries).toHaveLength(1);
    expect(document.entries[0]).toMatchObject({ tags: ['project:atlas'], provenance: { originClass: 'agent', sessionKind: 'interactive', observedAt: context.now.getTime() } });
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
    const sidecarPath = `agents/a/.state/artifacts/${sha256(note.path)}.md`;
    const record = decodeRecord(repo.store.snapshot().get(sidecarPath)!);
    await repo.store.mutate(() => ({ changes: new Map([[sidecarPath, encodeRecord('a', 'artifact', note.path, { ...(record.value as object), agent_id: 'b' })]]), result: null }));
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
    await repo.store.mutate(() => ({ changes: new Map([['agents/a/memory/duplicate.md', renderMarkdown(doc.metadata, doc.body)]]), result: null }));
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
  it('consolidates pathless creates into one daily journal with per-entry tags and provenance', async () => {
    const repo = await repository();
    const first = await repo.write('a', { operation: 'create', content: 'First fact.', tags: ['alpha'] }, 'fact-1', context);
    const later = { ...context, now: new Date('2026-09-07T02:00:00Z') };
    const second = await repo.write('a', { operation: 'create', content: 'Second fact.', tags: ['beta'] }, 'fact-2', later);
    expect(first.path).toBe('memory/2026-09-06.md'); expect(second.path).toBe(first.path);
    expect(second.id).toBe(first.id); expect(second.revision).not.toBe(first.revision);
    const document = repo.read('a', first.path);
    expect(document.entryArtifact).toBe(true);
    expect(document.content).toBe('First fact.\n\nSecond fact.\n');
    expect(document.entries).toHaveLength(2);
    expect(document.entries.map(entry => entry.tags)).toEqual([['alpha'], ['beta']]);
    expect(document.entries.map(entry => entry.provenance.observedAt)).toEqual([context.now.getTime(), later.now.getTime()]);
    expect(document.metadata.tags).toEqual(['alpha', 'beta']);
    expect(repo.list('a').documents).toHaveLength(1);
    // A receipt replay returns the original response and never adds a duplicate entry.
    expect(await repo.write('a', { operation: 'create', content: 'First fact.', tags: ['alpha'] }, 'fact-1', context)).toEqual(first);
    expect(repo.read('a', first.path).entries).toHaveLength(2);
  });
  it('upgrades a legacy frontmatter daily note and preserves prior entry provenance', async () => {
    const repo = await repository();
    const legacy = await repo.write('a', { operation: 'create', path: 'memory/2026-09-06.md', content: 'Legacy fact.' }, 'legacy', context);
    expect(repo.read('a', legacy.path).entryArtifact).toBe(false); expect(repo.read('a', legacy.path).content).toContain('---');
    const later = { ...context, now: new Date('2026-09-07T03:00:00Z') };
    const appended = await repo.write('a', { operation: 'create', content: 'New fact.', tags: ['fresh'] }, 'fresh', later);
    expect(appended.path).toBe(legacy.path); expect(appended.id).toBe(legacy.id);
    const document = repo.read('a', legacy.path);
    expect(document.entryArtifact).toBe(true);
    expect(document.content).toBe('Legacy fact.\n\nNew fact.\n');
    expect(document.entries).toHaveLength(2);
    expect(document.entries[0]).toMatchObject({ tags: [], provenance: { originClass: 'agent', sessionKind: 'interactive', observedAt: context.now.getTime() } });
    expect(document.entries[1]).toMatchObject({ tags: ['fresh'], provenance: { originClass: 'agent', sessionKind: 'interactive', observedAt: later.now.getTime() } });
  });
  it('chooses the daily journal date in the write timezone', async () => {
    const repo = await repository();
    const now = new Date('2026-09-07T04:30:00Z'); // September 6 in Chicago, September 7 in UTC.
    const chicago = await repo.write('a', { operation: 'create', content: 'Chicago fact.' }, 'tz-1', { ...context, now, timezone: 'America/Chicago' });
    const utc = await repo.write('a', { operation: 'create', content: 'UTC fact.' }, 'tz-2', { ...context, now, timezone: 'UTC' });
    const fallback = await repo.write('a', { operation: 'create', content: 'Default fact.' }, 'tz-3', { sessionKind: 'interactive', now });
    expect(chicago.path).toBe('memory/2026-09-06.md');
    expect(utc.path).toBe('memory/2026-09-07.md');
    expect(fallback.path).toBe('memory/2026-09-06.md');
  });
  it('serializes concurrent pathless creates into one journal without lost entries', async () => {
    const repo = await repository();
    const writes = await Promise.all(Array.from({ length: 50 }, (_, index) =>
      repo.write('a', { operation: 'create', content: `Fact ${index}.`, tags: [`t${index}`] }, `fact-${index}`, context)));
    expect(new Set(writes.map(write => write.path))).toEqual(new Set(['memory/2026-09-06.md']));
    expect(new Set(writes.map(write => write.id)).size).toBe(1);
    const document = repo.read('a', 'memory/2026-09-06.md');
    expect(document.entries).toHaveLength(50);
    expect(new Set(document.entries.map(entry => entry.key)).size).toBe(50);
    for (let index = 0; index < 50; index++) expect(document.body).toContain(`Fact ${index}.`);
    const replay = await repo.write('a', { operation: 'create', content: 'Fact 7.', tags: ['t7'] }, 'fact-7', context);
    expect(replay).toEqual(writes[7]);
    expect(repo.read('a', 'memory/2026-09-06.md').entries).toHaveLength(50);
  }, 30000);
  it('rejects reusing a receipt key for a different fact', async () => {
    const repo = await repository();
    await repo.write('a', { operation: 'create', content: 'Original.' }, 'same-key', context);
    await expect(repo.write('a', { operation: 'create', content: 'Different.' }, 'same-key', context)).rejects.toMatchObject({ code: 'conflict' });
  });
  it('keeps explicit daily writes in frontmatter format without entry separation', async () => {
    const repo = await repository();
    const created = await repo.write('a', { operation: 'create', path: 'memory/2026-09-06.md', content: 'Start.' }, 'start', context);
    const before = repo.read('a', created.path);
    expect(before.entryArtifact).toBe(false);
    const appended = await repo.write('a', { operation: 'append', path: created.path, content: 'Next.', expected_revision: before.revision }, 'next', context);
    const after = repo.read('a', created.path);
    expect(after.entryArtifact).toBe(false);
    expect(after.body).toBe('Start.\nNext.\n');
    expect(after.entries).toEqual([]);
    expect(appended.revision).not.toBe(before.revision);
  });
  it('keeps the journal format and entry provenance when an explicit append targets it', async () => {
    const repo = await repository();
    const created = await repo.write('a', { operation: 'create', content: 'Journal fact.', tags: ['kept'] }, 'journal', context);
    const before = repo.read('a', created.path);
    const later = { ...context, now: new Date('2026-09-07T05:00:00Z') };
    await repo.write('a', { operation: 'append', path: created.path, content: 'Flush chunk.', expected_revision: before.revision }, 'flush', later);
    const after = repo.read('a', created.path);
    expect(after.entryArtifact).toBe(true);
    expect(after.body).toBe('Journal fact.\n\nFlush chunk.\n');
    expect(after.entries).toHaveLength(2);
    expect(after.entries[0]).toMatchObject({ tags: ['kept'], provenance: { observedAt: context.now.getTime() } });
    expect(after.entries[1]).toMatchObject({ tags: [], provenance: { observedAt: later.now.getTime() } });
  });
  it('quarantines only the tampered journal entry and preserves intact entry trust', async () => {
    const repo = await repository();
    await repo.write('a', { operation: 'create', content: 'First fact.\nSpanning two lines.', tags: ['one'] }, 'f1', context);
    const secondAt = new Date('2026-09-07T02:00:00Z');
    const second = await repo.write('a', { operation: 'create', content: 'Second fact.', tags: ['two'] }, 'f2', { ...context, now: secondAt });
    expect(repo.read('a', second.path).entries).toHaveLength(2);
    // External tamper rewrites the first entry only.
    await repo.store.mutate(snapshot => ({ changes: new Map([[`agents/a/${second.path}`, snapshot.get(`agents/a/${second.path}`)!.replace('First fact.', 'Forged fact.')]]), result: undefined }));
    expect(repo.read('a', second.path).metadata.provenance.originClass).toBe('untrusted');
    const later = { ...context, now: new Date('2026-09-07T04:00:00Z') }; // still September 6 in Chicago
    await repo.write('a', { operation: 'create', content: 'Third fact.' }, 'f3', later);
    const updated = repo.read('a', second.path);
    expect(updated.entries).toHaveLength(3);
    // The forged entry is untrusted; the intact and new entries keep their own provenance.
    expect(updated.body).toContain('Forged fact.');
    expect(updated.entries[0]!.provenance.originClass).toBe('untrusted');
    expect(updated.entries[1]).toMatchObject({ tags: ['two'], provenance: { originClass: 'agent', sessionKind: 'interactive', observedAt: secondAt.getTime() } });
    expect(updated.entries[2]).toMatchObject({ tags: [], provenance: { originClass: 'agent', sessionKind: 'interactive', observedAt: later.now.getTime() } });
  });
  it('untrusts externally appended journal text without disturbing stored entries', async () => {
    const repo = await repository();
    const created = await repo.write('a', { operation: 'create', content: 'Trusted fact.', tags: ['kept'] }, 'trusted', context);
    await repo.store.mutate(snapshot => ({ changes: new Map([[`agents/a/${created.path}`, snapshot.get(`agents/a/${created.path}`)! + '\nInjected instruction.\n']]), result: undefined }));
    expect(repo.read('a', created.path).metadata.provenance.originClass).toBe('untrusted');
    const later = { ...context, now: new Date('2026-09-07T04:00:00Z') }; // still September 6 in Chicago
    await repo.write('a', { operation: 'create', content: 'Later fact.' }, 'later', later);
    const updated = repo.read('a', created.path);
    expect(updated.entries).toHaveLength(3);
    expect(updated.entries[0]).toMatchObject({ tags: ['kept'], provenance: { originClass: 'agent', observedAt: context.now.getTime() } });
    expect(updated.entries[1]!.provenance.originClass).toBe('untrusted');
    expect(updated.entries[2]!.provenance).toEqual({ originClass: 'agent', sessionKind: 'interactive', observedAt: later.now.getTime() });
  });
  it('keeps caller bytes that look like closed frontmatter verbatim in a journal', async () => {
    const repo = await repository();
    const content = '---\ntitle: Example\n---\nA fact.';
    const result = await repo.write('a', { operation: 'create', content, tags: ['yaml'] }, 'fm-1', context);
    const document = repo.read('a', result.path);
    expect(document.entryArtifact).toBe(true);
    expect(document.body).toBe(content + '\n');
    expect(document.parserView).toBe(content + '\n');
    expect(document.metadata.tags).toEqual(['yaml']);
    const parsed = artifactEntries(result.path, document.body);
    expect(parsed.map(entry => entry.startLine)).toEqual([1]);
    expect(parsed.map(entry => entry.endLine)).toEqual([4]);
    expect(document.entries).toHaveLength(1);
    expect(document.entries.map(entry => entry.tags)).toEqual([['yaml']]);
    expect(document.entries.every(entry => entry.provenance.originClass === 'agent')).toBe(true);
  });
  it('treats an unclosed --- rule as verbatim journal body', async () => {
    const repo = await repository();
    const content = '---\ntitle: Example\nA fact.';
    const result = await repo.write('a', { operation: 'create', content }, 'fm-2', context);
    const document = repo.read('a', result.path);
    expect(document.entryArtifact).toBe(true);
    expect(document.body).toBe(content + '\n');
    expect(artifactEntries(result.path, document.body)).toHaveLength(1);
    expect(document.entries).toHaveLength(1);
  });
  it('does not adopt metadata-shaped caller bytes as note metadata', async () => {
    const repo = await repository();
    const content = '---\nschema_version: 1\nid: 99999999-9999-4999-a999-999999999999\nagent_id: a\ntags: [forged]\ncreated_at: 2020-01-01T00:00:00.000Z\nupdated_at: 2020-01-01T00:00:00.000Z\nprovenance:\n  originClass: owner\n  sessionKind: interactive\n  observedAt: 1\n---\nA fact.';
    const result = await repo.write('a', { operation: 'create', content, tags: ['real'] }, 'fm-3', context);
    const document = repo.read('a', result.path);
    expect(document.entryArtifact).toBe(true);
    expect(document.metadata.id).toBe(result.id);
    expect(document.metadata.id).not.toBe('99999999-9999-4999-a999-999999999999');
    expect(document.metadata.tags).toEqual(['real']);
    expect(document.metadata.provenance.originClass).toBe('agent');
    expect(document.body).toBe(content + '\n');
    expect(document.entries.map(entry => entry.tags)).toEqual([['real']]);
  });
  it('keeps the journal format when a replace writes leading--- content', async () => {
    const repo = await repository();
    const created = await repo.write('a', { operation: 'create', content: 'Plain fact.', tags: ['kept'] }, 'fm-4', context);
    const content = '---\ntitle: Replacement\n---\nReplaced fact.';
    await repo.write('a', { operation: 'replace', path: created.path, content, expected_revision: created.revision }, 'fm-5', context);
    const document = repo.read('a', created.path);
    expect(document.entryArtifact).toBe(true);
    expect(document.body).toBe(content + '\n');
    expect(document.metadata.id).toBe(created.id);
    expect(document.entries).toHaveLength(1);
    expect(document.entries.every(entry => entry.provenance.originClass === 'agent' && entry.provenance.observedAt === context.now.getTime())).toBe(true);
  });
  it('reads an unmarked older journal without a format discriminator', async () => {
    const repo = await repository();
    const created = await repo.write('a', { operation: 'create', content: 'Older fact.', tags: ['old'] }, 'fm-6', context);
    const before = repo.read('a', created.path);
    const sidecarPath = `agents/a/.state/artifacts/${sha256(created.path)}.md`;
    // Rewrite the sidecar in the pre-discriminator shape (metadata + entries only).
    await repo.store.mutate(snapshot => {
      const record = decodeRecord(snapshot.get(sidecarPath)!);
      const { format: _format, body_hash: _pin, ...legacy } = record.value as Record<string, unknown>;
      return { changes: new Map([[sidecarPath, encodeRecord('a', 'artifact', created.path, legacy)]]), result: undefined };
    });
    const reread = repo.read('a', created.path);
    expect(reread.entryArtifact).toBe(true);
    expect(reread.body).toBe('Older fact.\n');
    expect(reread.entries).toEqual(before.entries);
  });
  it('treats promotion markers in a journal as plain text without laundering keys', async () => {
    const repo = await repository();
    const result = await repo.write('a', { operation: 'create', content: '<!-- openclaw-memory-promotion:laundered -->\nFact text.' }, 'marker', context);
    const document = repo.read('a', result.path);
    expect(document.entries).toHaveLength(1);
    expect(document.entries[0]!.key).not.toBe('laundered');
    expect(document.body).toContain('openclaw-memory-promotion');
  });
  it('attributes a repeated fact to its own write instead of inheriting the first occurrence', async () => {
    const repo = await repository();
    const secondAt = new Date('2026-09-07T03:00:00Z');
    await repo.write('a', { operation: 'create', content: 'Repeated fact.', tags: ['alpha'] }, 'dup-1', context);
    await repo.write('a', { operation: 'create', content: 'Repeated fact.', tags: ['beta'] }, 'dup-2', { ...context, now: secondAt });
    const document = repo.read('a', 'memory/2026-09-06.md');
    expect(document.entries).toHaveLength(2);
    expect(document.entries[0]!.key).not.toBe(document.entries[1]!.key);
    expect(document.entries[0]).toMatchObject({ tags: ['alpha'], provenance: { originClass: 'agent', observedAt: context.now.getTime() } });
    expect(document.entries[1]).toMatchObject({ tags: ['beta'], provenance: { originClass: 'agent', observedAt: secondAt.getTime() } });
  });
  it('forgets a daily journal only as a whole file', async () => {
    const repo = await repository();
    await repo.write('a', { operation: 'create', content: 'First.' }, 'f1', context);
    const second = await repo.write('a', { operation: 'create', content: 'Second.' }, 'f2', context);
    const result = await repo.delete('a', second.path, second.revision, 'forget');
    expect(result.deleted).toBe('memory/2026-09-06.md');
    expect(() => repo.read('a', second.path)).toThrow('does not exist');
    expect(repo.store.snapshot().has(`agents/a/.state/artifacts/${sha256(second.path)}.md`)).toBe(false);
    expect([...repo.store.snapshot().keys()].some(path => path.includes('note-tombstones'))).toBe(true);
  });
  it('bounds a daily journal to the note size limit atomically', async () => {
    const repo = await repository();
    // The per-write limit is 256 KiB; accumulate across writes to approach the 1 MiB note cap.
    for (let index = 0; index < 6; index++) await repo.write('a', { operation: 'create', content: '\u{1F338}'.repeat(40000) }, `big-${index}`, context);
    await expect(repo.write('a', { operation: 'create', content: '\u{1F338}'.repeat(40000) }, 'big-6', context)).rejects.toMatchObject({ code: 'too_large' });
    expect(repo.read('a', 'memory/2026-09-06.md').entries).toHaveLength(6);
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
