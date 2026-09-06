import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MarkdownStore, NoteRepository, SearchIndex } from '../../dist/index.js';
import { projectDocuments } from '../../dist/search/projection.js';

it('preserves upstream trailing annotation parsing, fragment inheritance and curated-only importance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-annotations-')); const store = await MarkdownStore.open(root); const notes = new NoteRepository(store);
  try {
    await notes.write('a', { operation: 'create', path: 'MEMORY.md', content: [
      '# Curated entries', '',
      '- Alpha deploy preference. <!-- trigger: alpha deploy --> <!-- importance: 4 --> <!-- project: alpha-key -->',
      '  Keep the alpha gateway local.',
      '- Beta deploy preference. <!-- trigger: beta deploy --> <!-- importance: 9 --> <!-- project: beta-key -->',
      '- Global deploy preference. <!-- trigger: global defaults --> <!-- importance: 7 -->',
    ].join('\n') }, 'curated');
    await notes.write('a', { operation: 'create', content: '- Daily note. <!-- trigger: should not inject --> <!-- importance: 10 -->' }, 'ordinary');
    const chunks = projectDocuments(notes.list('a').documents);
    // Original upstream index.test.ts fixture and recall metadata expectations;
    // project-key assertions are replaced by the service's explicit tag contract.
    expect(chunks.filter(chunk => chunk.path === 'MEMORY.md')).toMatchObject([
      { text: '- Alpha deploy preference.\n  Keep the alpha gateway local.', importance: 4, triggers: 'alpha deploy' },
      { text: '- Beta deploy preference.', importance: 9, triggers: 'beta deploy' },
      { text: '- Global deploy preference.', importance: 7, triggers: 'global defaults' },
    ]);
    const daily = chunks.find(chunk => chunk.path !== 'MEMORY.md')!; expect(daily.importance).toBeUndefined(); expect(daily.triggers).toBeUndefined(); expect(daily.text).not.toContain('<!--');
    const previous = notes.read('a', 'MEMORY.md');
    await notes.write('a', { operation: 'replace', path: 'MEMORY.md', expected_revision: previous.revision, content: '- ' + 'Oversized evidence. '.repeat(300) + ' <!-- importance: 8 --> <!-- trigger: backups; glacier, backups -->\n- Neutral neighbor.\n' }, 'large');
    const fragments = projectDocuments([notes.read('a', 'MEMORY.md')]);
    expect(fragments.filter(chunk => chunk.importance === 8).length).toBeGreaterThan(1);
    expect(fragments.filter(chunk => chunk.text.includes('Oversized')).every(chunk => chunk.importance === 8 && chunk.triggers === 'backups; glacier')).toBe(true);
    expect(fragments.find(chunk => chunk.text.includes('Neutral'))!.importance).toBeUndefined();
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('applies importance through the shipped SQLite keyword worker without treating tags as ranking inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-importance-')); const store = await MarkdownStore.open(join(root, 'repo')); const notes = new NoteRepository(store); const index = await SearchIndex.open(notes, ['a'], join(root, 'cache'));
  try {
    await notes.write('a', { operation: 'create', path: 'MEMORY.md', content: '- Orchard backup preference. <!-- importance: 1 -->\n- Orchard backup preference. <!-- importance: 10 -->\n', tags: ['project-orchard'] }, 'curated');
    const result = await index.search('a', { query: 'orchard', min_score: 0 }); expect(result.matches).toHaveLength(2);
    expect(result.matches[0]!.start_line).toBe(2); expect(result.matches[0]!.score).toBeGreaterThan(result.matches[1]!.score);
    expect((await index.search('a', { query: 'orchard', tags: ['project-orchard'], min_score: 0 })).matches).toEqual(result.matches);
    expect(result.matches.every(match => !match.snippet.includes('importance'))).toBe(true);
  } finally { await index.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});
