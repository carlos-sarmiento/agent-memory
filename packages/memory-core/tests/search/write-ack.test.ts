import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { MarkdownStore,NoteRepository,SearchIndex } from '../../dist/index.js';
it('bounds FTS acknowledgment to one second behind slow inference, retains the write, and reconciles later',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-fts-deadline-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);
 let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
 const index=await SearchIndex.open(notes,['a'],join(root,'cache'),{identity:'recorded',embed:async texts=>{entered();await held;return texts.map(()=>[1,1]);}});
 try{
  await notes.write('a',{operation:'create',content:'Orchard first source'},'first');
  const searching=index.search('a',{query:'orchard',min_score:0});await started;
  const before=Date.now();const written=await notes.write('a',{operation:'create',content:'Orchard second source'},'second',{indexAfterCommit:()=>index.acknowledgeWrite()});
  expect(Date.now()-before).toBeGreaterThanOrEqual(900);expect(Date.now()-before).toBeLessThan(2500);
  expect(written.indexing).toBe('pending');expect(notes.read('a',written.path).body).toContain('second source');
  expect(index.status()).toMatchObject({indexing_errors:1,reconciliation_pending:true});
  release();await searching;await index.reindex({keywordOnly:true});
  expect(index.status().reconciliation_pending).toBe(false);
  expect((await index.search('a',{query:'orchard',min_score:0})).matches).toHaveLength(2);
 }finally{release();await index.close();await store.close();await rm(root,{recursive:true,force:true});}
});
it('does not turn unavailable FTS into a failed committed write',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-fts-unavailable-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);const index=await SearchIndex.open(notes,['a'],join(root,'cache'));
 try{
  await index.close();
  const result=await notes.write('a',{operation:'create',content:'Durable orchard despite index outage'},'request',{indexAfterCommit:()=>index.acknowledgeWrite()});
  expect(result.indexing).toBe('pending');expect(notes.read('a',result.path).body).toContain('Durable orchard');expect(index.status().indexing_errors).toBe(1);
 }finally{await index.close();await store.close();await rm(root,{recursive:true,force:true});}
});
