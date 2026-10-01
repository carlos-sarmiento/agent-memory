import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { load as loadVectorExtension } from 'sqlite-vec';
import { encodeVector, nativeVectorKnn } from './native-vector.js';
import { KeywordReadCache } from './keyword-cache.js';
import { formatSearchSnippet } from './snippet.js';
import { ensureSearchSchema } from './schema.js';
import { MemoryKeywordRetrieval } from '../upstream/memory/manager-keyword-retrieval.js';
import { searchVector } from '../upstream/memory/manager-search.js';
import { mergeHybridResults, selectHybridSearchResults } from '../upstream/memory/hybrid.js';
import type { IndexedChunk } from './projection.js';
import { Mutex } from '../storage/mutex.js';
const db = new DatabaseSync(workerData.path, { readOnly: !!workerData.reader, allowExtension: true });
loadVectorExtension(db);
db.enableLoadExtension(false);
if (!workerData.reader) { db.exec('PRAGMA journal_mode=WAL'); ensureSearchSchema(db); }
db.exec('PRAGMA busy_timeout=5000');
db.exec(`CREATE TEMP TABLE search_scope (id TEXT PRIMARY KEY);
  CREATE TEMP VIEW memory_index_chunks AS SELECT c.rowid AS rowid,c.* FROM main.memory_index_chunks c JOIN search_scope s ON s.id=c.id;`);
const mutex = new Mutex();
const keywordCache = new KeywordReadCache(db);
let generation = '';
const metadata = new Map<string, IndexedChunk>();
function replace(chunks: IndexedChunk[], next: string, model: string, removed: string[], full: boolean) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (full) for (const table of ['memory_index_chunks_fts','memory_index_sources','memory_index_chunks','memory_index_chunk_provenance','service_chunk_metadata','service_chunk_tags','service_chunk_vectors']) db.exec(`DELETE FROM main.${table}`);
    const affected = new Map<string, { path: string; source: string }>();
    const read = db.prepare('SELECT rowid,path,source FROM main.memory_index_chunks WHERE id=?');
    const removeFts = db.prepare('DELETE FROM memory_index_chunks_fts WHERE rowid=?');
    const removeChunk = db.prepare('DELETE FROM main.memory_index_chunks WHERE id=?');
    const removeAux = ['memory_index_chunk_provenance','service_chunk_metadata','service_chunk_tags','service_chunk_vectors'].map(table => db.prepare(`DELETE FROM ${table} WHERE chunk_id=?`));
    if (!full) for (const id of [...removed, ...chunks.map(chunk => chunk.id)]) {
      const previous = read.get(id);
      if (!previous) continue;
      affected.set(`${previous.source}:${previous.path}`, { path: String(previous.path), source: String(previous.source) });
      removeFts.run(previous.rowid!); removeChunk.run(id);
      for (const statement of removeAux) statement.run(id);
    }
    const insert = db.prepare('INSERT INTO main.memory_index_chunks (id,path,source,start_line,end_line,hash,model,text,embedding,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const fts = db.prepare('INSERT INTO memory_index_chunks_fts (rowid,text,id,path,source,model,start_line,end_line) VALUES (?,?,?,?,?,?,?,?)');
    const provenance = db.prepare('INSERT INTO memory_index_chunk_provenance VALUES (?,?,?,?,?)');
    const meta = db.prepare('INSERT INTO service_chunk_metadata VALUES (?,?,?,?,?,?,?,?)');
    const vector = db.prepare('INSERT INTO service_chunk_vectors VALUES (?,?,?)');
    const tag = db.prepare('INSERT INTO service_chunk_tags VALUES (?,?)');
    const source = db.prepare('INSERT INTO memory_index_sources (path,source,hash,mtime,size) VALUES (?,?,?,?,?) ON CONFLICT(path,source) DO UPDATE SET hash=excluded.hash,mtime=excluded.mtime,size=excluded.size');
    for (const chunk of chunks) {
      const partition = `${chunk.agent}:${chunk.source}`;
      source.run(chunk.path,partition,chunk.revision,chunk.provenance.observedAt,0);
      const inserted = insert.run(chunk.id,chunk.path,partition,chunk.startLine,chunk.endLine,chunk.revision,chunk.vector ? model : '',chunk.text,'[]',Date.now());
      if (chunk.vector) vector.run(chunk.id, chunk.vector.length, encodeVector(chunk.vector));
      fts.run(inserted.lastInsertRowid,chunk.text,chunk.id,chunk.path,partition,model,chunk.startLine,chunk.endLine);
      provenance.run(chunk.id,chunk.provenance.originClass,chunk.provenance.sessionKind,chunk.provenance.observedAt,chunk.provenance.supersedesKey ?? null);
      meta.run(chunk.id,chunk.agent,chunk.artifactId,chunk.revision,JSON.stringify(chunk.tags),chunk.source,chunk.importance ?? null,chunk.triggers ?? null);
      for (const value of chunk.tags) tag.run(chunk.id,value);
    }
    const removeSource = db.prepare('DELETE FROM memory_index_sources WHERE path=? AND source=? AND NOT EXISTS (SELECT 1 FROM main.memory_index_chunks WHERE path=? AND source=?)');
    for (const source of affected.values()) removeSource.run(source.path, source.source, source.path, source.source);
    db.prepare('INSERT OR REPLACE INTO service_index_generation VALUES (1,?,?)').run(next,model);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  metadata.clear(); for (const chunk of chunks) metadata.set(chunk.id,chunk);
  generation = next;
}
interface Query { query: string; agents: string[]; tags: string[]; limit: number; minScore: number; vector?: number[]; model: string }
async function search(request: Query) {
  const timing = { start: performance.now(), keyword: 0, vector: 0 };
  // Both retrieval surfaces see only matching chunks, while BM25 still uses
  // the one global FTS corpus. Path recall selects the first *matching* entry.
  db.exec('DELETE FROM search_scope');
  const predicates = [`m.agent_id IN (${request.agents.map(() => '?').join(',')})`, ...request.tags.map(() => 'EXISTS (SELECT 1 FROM service_chunk_tags t WHERE t.chunk_id=m.chunk_id AND t.tag=?)')];
  db.prepare(`INSERT INTO search_scope SELECT m.chunk_id FROM service_chunk_metadata m WHERE ${predicates.join(' AND ')}`).run(...request.agents,...request.tags);
  // Each reader owns its TEMP scope and a WAL read transaction. No shared query state.
  metadata.clear();
  const readMetadata = db.prepare(`SELECT c.id,c.path,c.start_line,c.end_line,c.text,m.*,p.* FROM main.memory_index_chunks c
    JOIN service_chunk_metadata m ON m.chunk_id=c.id JOIN memory_index_chunk_provenance p ON p.chunk_id=c.id WHERE c.id=?`);
  const lookup = (id: string): IndexedChunk => {
    const cached = metadata.get(id); if (cached) return cached;
    const row = readMetadata.get(id)!;
    const chunk = {
      id: String(row.id), path: String(row.path), agent: String(row.agent_id), artifactId: String(row.artifact_id),
      revision: String(row.revision), source: String(row.source_kind), tags: JSON.parse(String(row.tags)),
      provenance: {originClass: row.origin_class, sessionKind: row.session_kind, observedAt: row.observed_at, ...(row.supersedes_key ? {supersedesKey: row.supersedes_key} : {})},
      importance: row.importance, startLine: row.start_line, endLine: row.end_line, text: String(row.text),
    } as IndexedChunk;
    metadata.set(id, chunk); return chunk;
  };
  const retrieval = new MemoryKeywordRetrieval(keywordCache.scoped(generation,request.agents,request.tags));
  const keyword = await retrieval.searchKeywordWithFallback(request.query,request.limit * 4,{ boostFallbackRanking: true },[]);
  timing.keyword = performance.now();
  const localKeyword = keyword.map(hit => ({ ...hit, source: lookup(hit.id).source }));
  let ranked;
  if (request.vector) {
    const vector = await searchVector({ db,vectorTable:'service_chunk_vectors',providerModel:request.model,queryVec:request.vector,limit:request.limit*4,snippetMaxChars:700,ensureVectorReady:async()=>true,runVectorKnn:async request=>nativeVectorKnn(db,request),sourceFilterChunks:{sql:'',params:[]},sourceFilterVec:{sql:'',params:[]} });
    timing.vector = performance.now();
    const merged = await mergeHybridResults({
      preserveChunkIdentity:true,
      vector:vector.map(hit=>({...hit,source:lookup(hit.id).source,vectorScore:hit.score,importance:lookup(hit.id).importance})),
      keyword:localKeyword.map(hit=>({...hit,rankingScore:hit.score})),
      vectorWeight:0.7,textWeight:0.3,mmr:{enabled:true,lambda:0.7},temporalDecay:{enabled:true,halfLifeDays:30},
    });
    ranked = selectHybridSearchResults({preserveChunkIdentity:true,merged,keyword:localKeyword,maxResults:request.limit,minScore:request.minScore});
  } else ranked = await retrieval.finalizeKeywordOnlyResults({results:localKeyword,temporalDecay:{enabled:true,halfLifeDays:30},maxResults:request.limit,minScore:request.minScore});
  if (process.env.MEMORY_SEARCH_PROFILE) console.error(JSON.stringify({keyword_ms: timing.keyword-timing.start, vector_ms: timing.vector ? timing.vector-timing.keyword : 0, total_ms: performance.now()-timing.start}));
  // Retrieval already clipped hit.snippet, potentially spending its whole budget on
  // layout padding. Render from this transaction's raw chunk, leaving index text
  // and physical source ranges intact.
  return { generation, mode: request.vector ? 'hybrid' : 'keyword', matches: ranked.map(hit => { const chunk = lookup((hit as {id:string}).id); return { chunkId:chunk.id,provenance:chunk.provenance,agent_id:chunk.agent,path:chunk.path,id:chunk.artifactId,revision:chunk.revision,start_line:hit.startLine,end_line:hit.endLine,score:hit.score,snippet:formatSearchSnippet(chunk.text),tags:chunk.tags }; }) };
}
parentPort!.on('message', (message: { id: number; operation: string; payload: any }) => {
  void mutex.run(async () => {
    try {
      let result: unknown;
      if (message.operation === 'replace') { replace(message.payload.chunks,message.payload.generation,message.payload.model,message.payload.removed,message.payload.full); result = generation; }
      else if (message.operation === 'ready') result = true;
      else if (message.operation === 'search') {
        db.exec('BEGIN');
        try {
          const state = db.prepare('SELECT generation,model FROM service_index_generation WHERE id=1').get();
          generation = String(state?.generation ?? '');
          result = await search({ ...message.payload, vector: state?.model === message.payload.model ? message.payload.vector : undefined });
        } finally { db.exec('ROLLBACK'); }
      }
      else throw new Error('Unknown index operation');
      parentPort!.postMessage({id:message.id,result});
    } catch (error) { parentPort!.postMessage({id:message.id,error:String(error)}); }
  });
});
