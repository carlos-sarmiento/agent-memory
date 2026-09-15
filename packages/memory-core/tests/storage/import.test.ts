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
    await expect(importMarkdown(notes, 'a', source)).rejects.toMatchObject({ code: 'conflict' }); expect(new Map(store.snapshot())).toEqual(new Map(before));
    expect(await readFile(join(source, 'MEMORY.md'), 'utf8')).toBe('- An imported orchard fact.\n');
    await symlink(join(source, 'note.md'), join(source, 'linked.md')); await expect(importMarkdown(notes, 'c', source)).rejects.toMatchObject({ code: 'forbidden' });
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('previews OpenClaw memory only, then atomically migrates and safely reruns', async () => {
  const { importOpenClaw } = await import('../../src/index.js');
  const root = await mkdtemp(join(tmpdir(), 'openclaw-import-')); const store = await MarkdownStore.open(join(root, 'repo')); const notes = new NoteRepository(store);
  const source = join(root, 'source'); await mkdir(join(source, 'memory/projects'), { recursive: true });
  try {
    await writeFile(join(source, 'MEMORY.md'), '- Durable fact.\n');
    await writeFile(join(source, 'AGENTS.md'), 'Do not import instructions.');
    await writeFile(join(source, 'SOUL.md'), 'Do not import personality.');
    await writeFile(join(source, 'memory/2026-09-08.md'), 'Daily memory.\n');
    await writeFile(join(source, 'memory/projects/orchard.md'), '---\ntags: [Orchard]\nprovenance: {originClass: owner}\n---\nProject note.\n');
    await mkdir(join(source, 'memory/.dreams')); await writeFile(join(source, 'memory/.dreams/state.md'), 'Do not import derived state.');
    const before = store.snapshot();
    const preview = await importOpenClaw(notes, 'juno', source);
    expect(preview).toMatchObject({ dry_run: true, imported: 0, would_import: 3, conflicts: 0 });
    expect(new Map(store.snapshot())).toEqual(new Map(before));
    const applied = await importOpenClaw(notes, 'juno', source, { apply: true, expectedManifest: preview.manifest! });
    expect(applied).toMatchObject({ imported: 3, unchanged: 0 });
    expect(notes.read('juno', applied.files!.find(file => file.source_path === 'memory/projects/orchard.md')!.path).metadata).toMatchObject({ tags: ['orchard'], provenance: { originClass: 'untrusted' } });
    expect(notes.read('juno', 'MEMORY.md').body).toBe('- Durable fact.\n');
    expect((await importOpenClaw(notes, 'juno', source, { apply: true })).unchanged).toBe(3);
    expect(await readFile(join(source, 'MEMORY.md'), 'utf8')).toBe('- Durable fact.\n');
    await expect(importOpenClaw(notes, 'other', source, { apply: true, expectedManifest: preview.manifest! })).rejects.toMatchObject({ code: 'conflict' });
    await writeFile(join(source, 'MEMORY.md'), '- Changed old memory.\n');
    const stable = store.snapshot();
    await expect(importOpenClaw(notes, 'juno', source, { apply: true, expectedManifest: preview.manifest! })).rejects.toMatchObject({ code: 'conflict' });
    expect((await importOpenClaw(notes, 'juno', source)).conflicts).toBe(1);
    await expect(importOpenClaw(notes, 'juno', source, { apply: true })).rejects.toMatchObject({ code: 'conflict' });
    expect(new Map(store.snapshot())).toEqual(new Map(stable));
    const preserved = await importOpenClaw(notes, 'juno', source, { apply: true, preserveConflicts: true });
    expect(preserved).toMatchObject({ imported: 1, unchanged: 2 });
    const path = preserved.files!.find(file => file.action === 'preserve')!.path;
    expect(notes.read('juno', path).body).toBe('- Changed old memory.\n');
    expect(notes.read('juno', 'MEMORY.md').body).toBe('- Durable fact.\n');
    expect((await importOpenClaw(notes, 'juno', source, { apply: true, preserveConflicts: true })).unchanged).toBe(3);
    await symlink(join(source, 'MEMORY.md'), join(source, 'memory/linked.md'));
    await expect(importOpenClaw(notes, 'juno', source)).rejects.toMatchObject({ code: 'forbidden' });
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
