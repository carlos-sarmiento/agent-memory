import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MarkdownStore, NoteRepository, importMarkdown } from '../../src/index.js';
it('copies atomically, defaults to untrusted and permits owner trust only through the operator flag', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-import-')); const store = await MarkdownStore.open(join(root, 'repo')); const notes = new NoteRepository(store);
  const source = join(root, 'source'); await mkdir(source);
  try {
    await writeFile(join(source, 'MEMORY.md'), '- An imported orchard fact.\n');
    await writeFile(join(source, 'note.md'), '---\ntags: [Project-Orchard]\nprovenance: {originClass: owner}\n---\nImported evidence.\n');
    expect(await importMarkdown(notes, 'a', source)).toMatchObject({ imported: 2 });
    expect(notes.read('a', 'memory/note.md').metadata).toMatchObject({ tags: ['project-orchard'], provenance: { originClass: 'untrusted' } });
    expect(notes.read('a', 'MEMORY.md').entries.every(entry => entry.provenance.originClass === 'untrusted')).toBe(true);
    await importMarkdown(notes, 'b', source, true); expect(notes.read('b', 'memory/note.md').metadata.provenance.originClass).toBe('owner');
    expect((await importMarkdown(notes, 'a', source)).unchanged).toBe(2);
    const before = store.snapshot(); await writeFile(join(source, 'additional.md'), 'Would be new.\n'); await writeFile(join(source, 'note.md'), 'Conflicting bytes.\n');
    await expect(importMarkdown(notes, 'a', source)).rejects.toMatchObject({ code: 'conflict' }); expect(store.snapshot()).toEqual(before);
    expect(await readFile(join(source, 'MEMORY.md'), 'utf8')).toBe('- An imported orchard fact.\n');
    await symlink(join(source, 'note.md'), join(source, 'linked.md')); await expect(importMarkdown(notes, 'c', source)).rejects.toMatchObject({ code: 'forbidden' });
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
