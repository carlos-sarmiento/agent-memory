import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MarkdownStore, NoteRepository } from '@oripoto/memory-core';
import { buildContext } from '../src/context.js';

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
