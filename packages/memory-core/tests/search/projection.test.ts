import { describe, expect, it } from 'vitest';
import { projectDocuments } from '../../src/search/projection.js';
import { artifactEntries, type NoteDocument, type NoteMetadata } from '../../src/storage/notes.js';

const provenance = { originClass: 'agent', sessionKind: 'interactive', observedAt: 1 } as const;
const metadata: NoteMetadata = { schema_version: 1, id: '11111111-1111-4111-a111-111111111111', agent_id: 'a', tags: [], created_at: '2026-09-06T00:00:00.000Z', updated_at: '2026-09-06T00:00:00.000Z', provenance };

function journal(texts: { text: string; tags: string[] }[], stale = false): NoteDocument {
  const body = texts.map(entry => entry.text).join('\n\n') + '\n';
  const parsed = artifactEntries('memory/2026-09-06.md', body);
  // A stale sidecar only covers the first entry, as an external append would leave it.
  const covered = stale ? parsed.slice(0, 1) : parsed;
  return {
    agent: 'a', path: 'memory/2026-09-06.md', metadata: { ...metadata, tags: [...new Set(texts.flatMap(entry => entry.tags))].sort() },
    revision: 'rev', content: body, body, parserView: body, entryArtifact: true,
    entries: covered.map((entry, index) => ({ key: entry.key, text_hash: entry.text_hash, tags: texts[index]!.tags, provenance, sources: [] })),
  };
}

function legacyDaily(): NoteDocument {
  return {
    agent: 'a', path: 'memory/2026-09-06.md', metadata: { ...metadata, tags: ['note-tag'] },
    revision: 'rev', content: '---\n{}\n---\nLegacy fact.\n', body: 'Legacy fact.\n', parserView: 'Legacy fact.\n', entries: [], entryArtifact: false,
  };
}

describe('daily journal projection', () => {
  it('projects journal entries with per-entry tags and provenance at document lines', () => {
    const chunks = projectDocuments([journal([{ text: 'Alpha fact.', tags: ['alpha'] }, { text: 'Beta fact.', tags: ['beta'] }])]);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ path: 'memory/2026-09-06.md', startLine: 1, tags: ['alpha'], provenance, source: 'memory' });
    expect(chunks[0]!.text).toContain('Alpha fact.');
    expect(chunks[1]).toMatchObject({ startLine: 3, tags: ['beta'], provenance });
    expect(chunks[1]!.text).toContain('Beta fact.');
  });
  it('keeps legacy frontmatter daily notes whole-document with note-level metadata', () => {
    const chunks = projectDocuments([legacyDaily()]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ startLine: 1, tags: ['note-tag'], provenance });
  });
  it('falls back to untrusted provenance for journal text a stale sidecar does not cover', () => {
    const chunks = projectDocuments([journal([{ text: 'Trusted fact.', tags: ['kept'] }, { text: 'Injected line.', tags: [] }], true)]);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ tags: ['kept'], provenance });
    expect(chunks[1]!.tags).toEqual([]);
    expect(chunks[1]!.provenance).toEqual({ originClass: 'untrusted', sessionKind: 'unknown', observedAt: 0 });
    expect(chunks[1]!.text).toContain('Injected line.');
  });
});
