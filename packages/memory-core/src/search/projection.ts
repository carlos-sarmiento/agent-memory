import { filterNonEmptyMemoryChunks } from '../upstream/memory/nonempty-chunks.js';
import { resolveChunkRecallMetadata } from '../upstream/memory/recall-metadata.js';
import { stripMemoryAnnotationCarriers } from '../upstream/host/curated-annotations.js';
import { chunkMarkdown, MEMORY_CHUNKING_VERSION } from '../upstream/host/chunking.js';
import { artifactEntries, isDailyNotePath, type NoteDocument } from '../storage/notes.js';
import { sha256, type Provenance, compareCodePoints } from '../storage/markdown.js';
export interface IndexedChunk {
  id: string; agent: string; path: string; artifactId: string; revision: string;
  startLine: number; endLine: number; text: string; tags: string[];
  source: 'memory' | 'sessions'; provenance: Provenance; vector?: number[];
  importance?: number; triggers?: string;
}
export function projectDocuments(documents: NoteDocument[]): IndexedChunk[] {
  const result: IndexedChunk[] = [];
  for (const doc of [...documents].sort((a,b) => compareCodePoints(a.agent,b.agent) || compareCodePoints(a.path,b.path))) {
    // Daily journals with entry metadata chunk per entry like MEMORY.md; legacy frontmatter dailies stay whole-document.
    const perEntry = doc.path === 'MEMORY.md' || doc.path.startsWith('memory/.dreams/session-corpus/') || (isDailyNotePath(doc.path) && doc.entries.length > 0);
    const journal = isDailyNotePath(doc.path);
    const sources = perEntry ? artifactEntries(doc.path,doc.parserView).map(entry => {
      const metadata = doc.entries.find(value => value.key === entry.key && value.text_hash === entry.text_hash);
      // Journals compose exact document lines from the entry text; MEMORY.md and corpus keep the padded upstream layout.
      return { offset: journal ? entry.startLine - 1 : 0, text: journal ? entry.text : '\n'.repeat(entry.startLine - 1) + entry.text, tags: metadata?.tags ?? [], provenance: metadata?.provenance ?? { originClass: 'untrusted' as const, sessionKind: 'unknown' as const, observedAt: 0 } };
    }) : [{ offset: 0, text: doc.parserView, tags: doc.metadata.tags, provenance: doc.metadata.provenance }];
    const sourceLines = doc.parserView.replace(/\r\n/gu, '\n').split('\n');
    let ordinal = 0;
    for (const source of sources) for (const chunk of filterNonEmptyMemoryChunks(chunkMarkdown(stripMemoryAnnotationCarriers(source.text), { tokens: 400, overlap: 80, perEntry }))) {
      const recall = resolveChunkRecallMetadata({ curatedRoot: doc.path === 'MEMORY.md', projectScopeEligible: false, sourceLines, chunk });
      result.push({ ...(recall.importance === null ? {} : { importance: recall.importance }), ...(recall.triggers === null ? {} : { triggers: recall.triggers }), id: sha256(JSON.stringify([doc.agent,doc.path,doc.revision,chunk.startLine,chunk.endLine,MEMORY_CHUNKING_VERSION,ordinal++])),
        agent: doc.agent, path: doc.path, artifactId: doc.metadata.id, revision: doc.revision,
        startLine: chunk.startLine + source.offset, endLine: chunk.endLine + source.offset, text: chunk.text,
        tags: source.tags, provenance: source.provenance,
        source: doc.path.startsWith('memory/.dreams/session-corpus/') ? 'sessions' : 'memory',
      });
    }
  }
  return result;
}
