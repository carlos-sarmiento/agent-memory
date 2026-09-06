import type { DatabaseSync } from 'node:sqlite';
import type { KeywordSearchHit } from '../upstream/memory/manager-keyword-retrieval.js';
/** Scope is installed by the serial worker before calling ported retrieval. */
export class RetrievalHost {
  readonly fts = { enabled: true, available: true };
  readonly settings = { store: { fts: { tokenizer: 'unicode61' as const } } };
  readonly workspaceDir = undefined;
  constructor(readonly db: DatabaseSync) {}
  buildSourceFilter(table?: string, _sources?: string[]) {
    if (table === 'memory_index_paths_fts') return { sql: ` AND EXISTS (SELECT 1 FROM memory_index_chunks scoped WHERE scoped.path = ${table}.path AND scoped.source = ${table}.source)`, params: [] };
    return { sql: '', params: [] };
  }
  attachRecallMetadata<T extends { id: string }>(results: T[]): T[] {
    const read = this.db.prepare('SELECT importance, triggers FROM service_chunk_metadata WHERE chunk_id = ?');
    return results.map(result => { const row = read.get(result.id); return { ...result, ...(typeof row?.importance === 'number' ? { importance: row.importance } : {}), ...(typeof row?.triggers === 'string' ? { triggers: row.triggers } : {}) }; });
  }
  toMemorySearchResults(results: KeywordSearchHit[]) { return results; }
}
