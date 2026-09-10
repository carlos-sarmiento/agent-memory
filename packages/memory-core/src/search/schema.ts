import type { DatabaseSync } from 'node:sqlite';
import { ensureMemoryChunkFtsSchema, ensureMemoryPathFtsSchema } from '../upstream/host/memory-schema-fts.js';
/** Rebuildable projection only: no legacy database migration or durable state. */
export function ensureSearchSchema(db: DatabaseSync, options: { ftsEnabled?: boolean; ftsTokenizer?: 'unicode61' | 'trigram' } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_index_generation (id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL, model TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS memory_index_sources (
      id INTEGER PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL,
      hash TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL,
      UNIQUE(path, source)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memory_index_chunks (
      id TEXT PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL,
      start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
      hash TEXT NOT NULL, model TEXT NOT NULL, text TEXT NOT NULL,
      embedding TEXT NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS chunk_path ON memory_index_chunks(source,path,start_line,end_line,id);
    CREATE TABLE IF NOT EXISTS memory_index_chunk_provenance (
      chunk_id TEXT PRIMARY KEY, origin_class TEXT NOT NULL, session_kind TEXT NOT NULL,
      observed_at REAL NOT NULL, supersedes_key TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS service_chunk_metadata (
      chunk_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, artifact_id TEXT NOT NULL,
      revision TEXT NOT NULL, tags TEXT NOT NULL, source_kind TEXT NOT NULL,
      importance REAL, triggers TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS chunk_agent ON service_chunk_metadata(agent_id,chunk_id);
    CREATE TABLE IF NOT EXISTS service_chunk_vectors (chunk_id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, embedding BLOB NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS service_chunk_tags (chunk_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY(tag,chunk_id)) STRICT;
  `);
  if (options.ftsEnabled !== false) {
    const tokenizeClause = options.ftsTokenizer === 'trigram' ? ", tokenize='trigram case_sensitive 0'" : ", tokenize='unicode61'";
    ensureMemoryChunkFtsSchema({ db, ftsTable: 'memory_index_chunks_fts', tokenizeClause });
    ensureMemoryPathFtsSchema({ db, tokenizeClause });
  }
  return { ftsAvailable: options.ftsEnabled !== false, ftsError: undefined as string | undefined };
}
