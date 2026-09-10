import type { DatabaseSync } from 'node:sqlite';
import type { VectorKnnRequest, VectorKnnResponse } from '../upstream/memory/manager-search-knn.js';

/** Normalize before float32 conversion, including finite values outside float32 range. */
export function encodeVector(vector: number[]): Float32Array {
  let scale = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new Error('Invalid vector value');
    scale = Math.max(scale, Math.abs(value));
  }
  if (!scale) throw new Error('Empty or zero vector');
  let squares = 0;
  for (const value of vector) squares += (value / scale) ** 2;
  const norm = Math.sqrt(squares);
  return Float32Array.from(vector, value => value / scale / norm);
}

/** Exact cosine top-k over the already-filtered scope, evaluated in native code.
 * Binary vectors stay in SQLite; only the retained result rows cross into JS.
 */
export function nativeVectorKnn(db: DatabaseSync, request: VectorKnnRequest): VectorKnnResponse {
  const query = encodeVector(request.queryVec);
  const rows = db.prepare(`
    SELECT c.id,c.path,c.start_line,c.end_line,c.text,m.source_kind AS source,
           vec_distance_cosine(v.embedding,?) AS dist
    FROM search_scope scope
    JOIN service_chunk_vectors v ON v.chunk_id=scope.id
    JOIN main.memory_index_chunks c ON c.id=v.chunk_id
    JOIN service_chunk_metadata m ON m.chunk_id=c.id
    WHERE v.dimensions=? AND c.model IN (${request.providerModels.map(() => '?').join(',')})
    ORDER BY dist ASC,c.rowid ASC LIMIT ?
  `).all(query, query.length, ...request.providerModels, request.limit) as VectorKnnResponse['rows'];
  return { rows, fallbackScanRequired: false };
}
