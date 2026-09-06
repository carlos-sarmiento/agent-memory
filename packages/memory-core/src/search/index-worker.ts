import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { ensureSearchSchema } from './schema.js';
import { MemoryKeywordRetrieval } from '../upstream/memory/manager-keyword-retrieval.js';
import { searchVector } from '../upstream/memory/manager-search.js';
import { mergeHybridResults, selectHybridSearchResults } from '../upstream/memory/hybrid.js';
import type { IndexedChunk } from './projection.js';
import { Mutex } from '../storage/mutex.js';
const db = new DatabaseSync(workerData.path);
ensureSearchSchema(db);
db.exec(`CREATE TEMP TABLE search_scope (id TEXT PRIMARY KEY);
  CREATE TEMP VIEW memory_index_chunks AS SELECT c.rowid AS rowid,c.* FROM main.memory_index_chunks c JOIN search_scope s ON s.id=c.id;`);
const mutex = new Mutex();
let generation = '';
const metadata = new Map<string, IndexedChunk>();
function replace(chunks: IndexedChunk[], next: string, model: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['memory_index_chunks_fts','memory_index_sources','memory_index_chunks','memory_index_chunk_provenance','service_chunk_metadata','service_chunk_tags']) db.exec(`DELETE FROM main.${table}`);
    const insert = db.prepare('INSERT INTO main.memory_index_chunks (id,path,source,start_line,end_line,hash,model,text,embedding,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const fts = db.prepare('INSERT INTO memory_index_chunks_fts (text,id,path,source,model,start_line,end_line) VALUES (?,?,?,?,?,?,?)');
    const provenance = db.prepare('INSERT INTO memory_index_chunk_provenance VALUES (?,?,?,?,?)');
    const meta = db.prepare('INSERT INTO service_chunk_metadata VALUES (?,?,?,?,?,?,?,?)');
    const tag = db.prepare('INSERT INTO service_chunk_tags VALUES (?,?)');
    const source = db.prepare('INSERT OR IGNORE INTO memory_index_sources (path,source,hash,mtime,size) VALUES (?,?,?,?,?)');
    for (const chunk of chunks) {
      const partition = `${chunk.agent}:${chunk.source}`;
      source.run(chunk.path,partition,chunk.revision,chunk.provenance.observedAt,0);
      insert.run(chunk.id,chunk.path,partition,chunk.startLine,chunk.endLine,chunk.revision,chunk.vector ? model : '',chunk.text,JSON.stringify(chunk.vector ?? []),Date.now());
      fts.run(chunk.text,chunk.id,chunk.path,partition,model,chunk.startLine,chunk.endLine);
      provenance.run(chunk.id,chunk.provenance.originClass,chunk.provenance.sessionKind,chunk.provenance.observedAt,chunk.provenance.supersedesKey ?? null);
      meta.run(chunk.id,chunk.agent,chunk.artifactId,chunk.revision,JSON.stringify(chunk.tags),chunk.source,chunk.importance ?? null,chunk.triggers ?? null);
      for (const value of chunk.tags) tag.run(chunk.id,value);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  metadata.clear(); for (const chunk of chunks) metadata.set(chunk.id,chunk);
  generation = next;
}
interface Query { query: string; agents: string[]; tags: string[]; limit: number; minScore: number; vector?: number[]; model: string }
async function search(request: Query) {
  // Both retrieval surfaces see only matching chunks, while BM25 still uses
  // the one global FTS corpus. Path recall selects the first *matching* entry.
  db.exec('DELETE FROM search_scope');
  const predicates = [`m.agent_id IN (${request.agents.map(() => '?').join(',')})`, ...request.tags.map(() => 'EXISTS (SELECT 1 FROM service_chunk_tags t WHERE t.chunk_id=m.chunk_id AND t.tag=?)')];
  db.prepare(`INSERT INTO search_scope SELECT m.chunk_id FROM service_chunk_metadata m WHERE ${predicates.join(' AND ')}`).run(...request.agents,...request.tags);
  const retrieval = new MemoryKeywordRetrieval(db);
  const keyword = await retrieval.searchKeywordWithFallback(request.query,request.limit * 4,{ boostFallbackRanking: true },[]);
  const localKeyword = keyword.map(hit => ({ ...hit, source: metadata.get(hit.id)!.source }));
  let ranked;
  if (request.vector) {
    const vector = await searchVector({ db,vectorTable:'unused',providerModel:request.model,queryVec:request.vector,limit:request.limit*4,snippetMaxChars:700,ensureVectorReady:async()=>false,sourceFilterChunks:{sql:'',params:[]},sourceFilterVec:{sql:'',params:[]} });
    const merged = await mergeHybridResults({
      preserveChunkIdentity:true,
      vector:vector.map(hit=>({...hit,source:metadata.get(hit.id)!.source,vectorScore:hit.score,importance:metadata.get(hit.id)!.importance})),
      keyword:localKeyword.map(hit=>({...hit,rankingScore:hit.score})),
      vectorWeight:0.7,textWeight:0.3,mmr:{enabled:true,lambda:0.7},temporalDecay:{enabled:true,halfLifeDays:30},
    });
    ranked = selectHybridSearchResults({preserveChunkIdentity:true,merged,keyword:localKeyword,maxResults:request.limit,minScore:request.minScore});
  } else ranked = await retrieval.finalizeKeywordOnlyResults({results:localKeyword,temporalDecay:{enabled:true,halfLifeDays:30},maxResults:request.limit,minScore:request.minScore});
  return { generation, matches: ranked.map(hit => { const chunk = metadata.get((hit as {id:string}).id)!; return { chunkId:chunk.id,agent_id:chunk.agent,path:chunk.path,id:chunk.artifactId,revision:chunk.revision,start_line:hit.startLine,end_line:hit.endLine,score:hit.score,snippet:Array.from(hit.snippet).slice(0,1000).join(''),tags:chunk.tags }; }) };
}
parentPort!.on('message', (message: { id: number; operation: string; payload: any }) => {
  void mutex.run(async () => {
    try {
      let result: unknown;
      if (message.operation === 'replace') { replace(message.payload.chunks,message.payload.generation,message.payload.model); result = generation; }
      else if (message.operation === 'search') result = await search(message.payload);
      else throw new Error('Unknown index operation');
      parentPort!.postMessage({id:message.id,result});
    } catch (error) { parentPort!.postMessage({id:message.id,error:String(error)}); }
  });
});
