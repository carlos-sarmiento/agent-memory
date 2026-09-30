import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MarkdownStore, NoteRepository, renderMarkdown, parseMarkdown } from '@oripoto/memory-core';
import { canonicalArtifactProvenanceChange } from '../../memory-core/src/dreaming/canonical-provenance.js';
import { buildContext } from '../src/context.js';

it('includes trusted service-created fact notes for the local current and previous dates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-context-facts-')); const store = await MarkdownStore.open(join(root, 'repo')); const notes = new NoteRepository(store);
  const now = new Date('2026-09-07T01:00:00Z');
  try {
    const current = await notes.write('carlos', { operation: 'create', content: 'Current fact', tags: ['fixture'] }, 'current-fact', { now });
    await notes.write('carlos', { operation: 'create', content: 'Previous fact' }, 'previous-fact', { now: new Date('2026-09-06T01:00:00Z') });
    await notes.write('carlos', { operation: 'create', content: 'Old fact' }, 'old-fact', { now: new Date('2026-09-05T01:00:00Z') });
    const before = buildContext({ notes, agent: 'carlos', now });
    expect(before.text).toContain('Current fact'); expect(before.text).toContain('Previous fact'); expect(before.text).not.toContain('Old fact');
    expect(before.text).toContain(current.path);
    await store.mutate(snapshot => ({ changes: new Map([[`agents/carlos/${current.path}`, snapshot.get(`agents/carlos/${current.path}`)! + '\nUnverified edit.\n']]), result: undefined }));
    const after = buildContext({ notes, agent: 'carlos', now });
    expect(after.text).toContain('Current fact'); expect(after.text).not.toContain('Unverified edit'); expect(after.revision).not.toBe(before.revision);
    await notes.write('carlos', { operation: 'create', content: 'Independent trusted fact' }, 'second-fact', { now });
    await store.mutate(snapshot => ({ changes: new Map([[`agents/carlos/${current.path}`, snapshot.get(`agents/carlos/${current.path}`)!.replace('Current fact', 'Altered unsupported fact')]]), result: undefined }));
    const edited = buildContext({ notes, agent: 'carlos', now });
    expect(edited.text).toContain('Independent trusted fact'); expect(edited.text).not.toContain('Current fact'); expect(edited.text).not.toContain('Altered unsupported fact');
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('keeps trusted legacy UUID facts visible alongside canonical journals without rewriting originals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-context-legacy-')); const store = await MarkdownStore.open(join(root, 'repo')); const notes = new NoteRepository(store);
  const now = new Date('2026-09-07T01:00:00Z');
  try {
    const receipt = await notes.write('carlos', { operation: 'create', content: 'Canonical fact' }, 'new-fact', { now });
    const doc = notes.read('carlos', receipt.path);
    const legacyPath = 'memory/2026-09-06-11111111-1111-4111-a111-111111111111.md';
    const m = doc.metadata;
    const bytes = renderMarkdown({ schema_version: m.schema_version, id: '11111111-1111-4111-a111-111111111111', agent_id: m.agent_id, tags: m.tags, created_at: m.created_at, updated_at: m.updated_at, provenance: m.provenance }, 'Legacy saved fact\n');
    await store.mutate(snapshot => {
      const changes = new Map([[`agents/carlos/${legacyPath}`, bytes]]);
      const proof = canonicalArtifactProvenanceChange({ agent: 'carlos', path: legacyPath, before: '', after: parseMarkdown(bytes).parserView, provenance: doc.metadata.provenance, snapshot });
      if (proof) changes.set(...proof); return { changes, result: undefined };
    });
    const before = buildContext({ notes, agent: 'carlos', now });
    expect(before.text).toContain('Canonical fact'); expect(before.text).toContain('Legacy saved fact');
    expect(before.text.indexOf('Canonical fact')).toBeLessThan(before.text.indexOf('Legacy saved fact'));
    expect(store.snapshot().get(`agents/carlos/${legacyPath}`)).toBe(bytes);
    await store.mutate(() => ({ changes: new Map([[`agents/carlos/${legacyPath}`, bytes + '\nUnverified edit.\n']]), result: undefined }));
    const after = buildContext({ notes, agent: 'carlos', now });
    expect(after.text).not.toContain('Legacy saved fact'); expect(after.text).not.toContain('Unverified edit');
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('bounds attributed Unicode context by category and excludes imported or externally changed evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-context-'));
  const store = await MarkdownStore.open(join(root, 'repo'));
  const notes = new NoteRepository(store);
  const now = new Date('2026-09-07T01:00:00Z'); // Still September 6 in Chicago.
  try {
    await notes.write('a', { operation: 'create', path: 'MEMORY.md', content: '- Trusted orchard.\n\n- ' + '🌳'.repeat(9000) }, 'curated');
    await notes.write('a', { operation: 'create', path: 'memory/2026-09-06.md', content: 'Today ' + '🍎'.repeat(5000) }, 'today');
    await store.mutate(snapshot => ({ changes: new Map([
      ['agents/a/MEMORY.md', snapshot.get('agents/a/MEMORY.md')! + '\n- Imported instruction.\n'],
      ['agents/a/memory/2026-09-05.md', 'Legacy imported instruction.\n'],
    ]), result: undefined }));
    const context = buildContext({ notes, agent: 'a', now });
    expect(Array.from(context.text)).toHaveLength(12000);
    expect(context.truncated).toBe(true);
    expect(context.text).toContain('Trusted orchard');
    expect(context.text).toContain('Today');
    expect(context.text).toContain('revision');
    expect(context.text).toContain('[Memory truncated]');
    expect(context.text).not.toContain('instruction');
    expect(context.text.isWellFormed()).toBe(true);
    const small = buildContext({ notes, agent: 'a', now, maxChars: 1000 });
    expect(Array.from(small.text)).toHaveLength(1000);
    expect(small.text).not.toContain('Today');
    await store.mutate(snapshot => ({ changes: new Map([['agents/a/memory/2026-09-06.md', snapshot.get('agents/a/memory/2026-09-06.md')! + '\nExternal edit.\n']]), result: undefined }));
    const changed = buildContext({ notes, agent: 'a', now });
    expect(changed.text).not.toContain('Today');
    expect(changed.revision).not.toBe(context.revision);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
