import { chunkMarkdown, MEMORY_CHUNKING_VERSION } from '../upstream/host/chunking.js';
import { artifactEntries, type NoteDocument } from '../storage/notes.js';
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
    const sources = (doc.path === 'MEMORY.md' || doc.path.startsWith('memory/.dreams/session-corpus/')) ? artifactEntries(doc.path,doc.parserView).map(entry => {
      const metadata = doc.entries.find(value => value.key === entry.key && value.text_hash === entry.text_hash);
      return { text: '\n'.repeat(entry.startLine - 1) + entry.text, tags: metadata?.tags ?? [], provenance: metadata?.provenance ?? { originClass: 'untrusted' as const, sessionKind: 'unknown' as const, observedAt: 0 } };
    }) : [{ text: doc.parserView, tags: doc.metadata.tags, provenance: doc.metadata.provenance }];
    let ordinal = 0;
    for (const source of sources) for (const chunk of chunkMarkdown(source.text, { tokens: 400, overlap: 80 })) {
      result.push({ id: sha256(JSON.stringify([doc.agent,doc.path,doc.revision,chunk.startLine,chunk.endLine,MEMORY_CHUNKING_VERSION,ordinal++])),
        agent: doc.agent, path: doc.path, artifactId: doc.metadata.id, revision: doc.revision,
        startLine: chunk.startLine, endLine: chunk.endLine, text: chunk.text,
        tags: source.tags, provenance: source.provenance,
        source: doc.path.startsWith('memory/.dreams/session-corpus/') ? 'sessions' : 'memory',
      });
    }
  }
  return result;
}
