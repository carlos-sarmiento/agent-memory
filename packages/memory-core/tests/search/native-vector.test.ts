import { DatabaseSync } from 'node:sqlite';
import { load } from 'sqlite-vec';
import { expect, it } from 'vitest';
import { encodeVector, nativeVectorKnn } from '../../src/search/native-vector.js';
import { ensureSearchSchema } from '../../src/search/schema.js';
import { searchVector, searchKeyword } from '../../src/upstream/memory/manager-search.js';
import { bm25RankToScore, buildFtsQuery } from '../../src/upstream/memory/hybrid.js';

it('matches exact JS cosine retrieval after prefiltering across models and sparse scopes', async () => {
  const db = new DatabaseSync(':memory:', { allowExtension: true }); load(db); db.enableLoadExtension(false); ensureSearchSchema(db);
  db.exec('CREATE TEMP TABLE search_scope(id TEXT PRIMARY KEY)');
  db.exec('CREATE TEMP VIEW memory_index_chunks AS SELECT c.rowid AS rowid,c.* FROM main.memory_index_chunks c JOIN search_scope s ON s.id=c.id');
  try {
    for (let n=0; n<250; n++) {
      const vector=Array.from({length:64},(_,i)=>Math.sin((n+1)*(i+1)*.731));
      const model=n%2?'other':'wanted';
      db.prepare('INSERT INTO main.memory_index_chunks VALUES (?,?,?,?,?,?,?,?,?,?)').run(String(n),'same.md','a:memory',1,1,'revision',model,`Evidence ${n}`,JSON.stringify(vector),0);
      db.prepare('INSERT INTO service_chunk_vectors VALUES (?,?,?)').run(String(n),vector.length,encodeVector(vector));
      db.prepare('INSERT INTO service_chunk_metadata VALUES (?,?,?,?,?,?,?,?)').run(String(n),'a',String(n),'revision','[]','memory',null,null);
      db.prepare('INSERT INTO memory_index_chunk_provenance VALUES (?,?,?,?,?)').run(String(n),'owner','interactive',1,null);
      if(n%7===0)db.prepare('INSERT INTO search_scope VALUES (?)').run(String(n));
    }
    const params={db,vectorTable:'service_chunk_vectors',providerModel:'wanted',queryVec:Array.from({length:64},(_,i)=>Math.cos(i*.51)),limit:10,snippetMaxChars:700,sourceFilterChunks:{sql:'',params:[]},sourceFilterVec:{sql:'',params:[]}};
    const expected=await searchVector({...params,ensureVectorReady:async()=>false});
    const actual=await searchVector({...params,ensureVectorReady:async()=>true,runVectorKnn:async request=>nativeVectorKnn(db,request)});
    expect(actual.map(hit=>hit.id)).toEqual(expected.map(hit=>hit.id));
    actual.forEach((hit,i)=>{expect(hit.score).toBeCloseTo(expected[i]!.score,6);expect(hit.provenance).toEqual(expected[i]!.provenance);});
    db.exec('DELETE FROM search_scope');
    expect((await searchVector({...params,ensureVectorReady:async()=>true,runVectorKnn:async request=>nativeVectorKnn(db,request)}))).toEqual([]);
  } finally { db.close(); }
});

it('normalizes extreme finite vectors without overflow and rejects invalid input',()=>{
  expect([...encodeVector([1e300,1e300])]).toEqual([...encodeVector([1e-300,1e-300])]);
  for(const value of [[],[0,0],[Infinity,1],[NaN,1]])expect(()=>encodeVector(value)).toThrow();
});

it('preserves global BM25 results while using native FTS rank ordering with a sparse scope',async()=>{
  const db=new DatabaseSync(':memory:');ensureSearchSchema(db);
  db.exec('CREATE TEMP TABLE search_scope(id TEXT PRIMARY KEY)');
  db.exec('CREATE TEMP VIEW memory_index_chunks AS SELECT c.rowid AS rowid,c.* FROM main.memory_index_chunks c JOIN search_scope s ON s.id=c.id');
  try{
    for(let i=0;i<300;i++){
      const text=`orchard ${'apple '.repeat(i%13+1)} ${'pear '.repeat(i%17+1)}`;
      db.prepare('INSERT INTO main.memory_index_chunks VALUES (?,?,?,?,?,?,?,?,?,?)').run(String(i),`note-${i}.md`,'memory',1,1,'revision','model',text,'[]',0);
      db.prepare('INSERT INTO memory_index_chunks_fts(text,id,path,source,model,start_line,end_line) VALUES (?,?,?,?,?,?,?)').run(text,String(i),`note-${i}.md`,'memory','model',1,1);
      if(i%7===0)db.prepare('INSERT INTO search_scope VALUES (?)').run(String(i));
    }
    const params={db,ftsTable:'memory_index_chunks_fts',query:'orchard apple',limit:20,snippetMaxChars:700,sourceFilter:{sql:'',params:[]},buildFtsQuery,bm25RankToScore};
    expect(await searchKeyword({...params,useNativeRank:true})).toEqual(await searchKeyword(params));
  }finally{db.close();}
});
