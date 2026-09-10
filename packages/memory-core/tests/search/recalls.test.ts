import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { MarkdownStore,NoteRepository,SearchIndex,createSearchRecallRecorder,decodeRecord } from '../../dist/index.js';
function recalls(store:MarkdownStore,agent:string){return[...store.snapshot()].filter(([path])=>path.startsWith(`agents/${agent}/.state/records/short-term-recall/`)).map(([,bytes])=>decodeRecord(bytes).value as {path:string;recallCount:number});}
it('records only returned self evidence, deduplicates effects, and leaves foreign reads without writes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-recalls-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);const index=await SearchIndex.open(notes,['a','b'],join(root,'cache'));
 index.setRecallRecorder(createSearchRecallRecorder({store,scratchRoot:join(root,'scratch')}));
 try{
  await notes.write('a',{operation:'create',content:'Plant orchard apple trees near the river.'},'a');await notes.write('b',{operation:'create',content:'Plant orchard pear trees near the bridge.'},'b');
  const foreign=[...store.snapshot()].filter(([path])=>path.startsWith('agents/b/'));
  const input={query:'orchard',agents:'all' as const,min_score:0};const first=await index.search('a',input,undefined,'request-1');expect(first.matches).toHaveLength(2);expect(first.recall_recorded).toBe(false);await index.flushRecalls();expect(recalls(store,'a').map(value=>value.recallCount)).toEqual([1]);expect(recalls(store,'b')).toEqual([]);
  await notes.write('a',{operation:'create',content:'Plant orchard citrus trees near the shelter.'},'new');await index.reindex();
  const retry=await index.search('a',input,undefined,'request-1');expect(retry.matches).toHaveLength(3);expect(recalls(store,'a').map(value=>value.recallCount)).toEqual([1]);
  expect([...store.snapshot()].filter(([path])=>path.startsWith('agents/b/'))).toEqual(foreign);
  const before=[...store.snapshot()];const other=await index.search('a',{query:'orchard',agents:['b'],min_score:0},undefined,'foreign-only');expect(other.matches).toHaveLength(1);expect(other.recall_recorded).toBe(false);expect([...store.snapshot()]).toEqual(before);
  await expect(index.search('a',{query:'orchard',agents:['b'],min_score:0},undefined,'request-1')).rejects.toMatchObject({code:'conflict'});
  await expect(index.search('a',{query:'river',min_score:0},undefined,'request-1')).rejects.toMatchObject({code:'conflict'});
  await index.search('a',input,undefined,'request-2');await index.flushRecalls();
  const events=[...store.snapshot()].filter(([path])=>path.startsWith('agents/a/.state/records/memory-host.events/')).map(([,bytes])=>(decodeRecord(bytes).value as {value:{sequence:number}}).value.sequence).sort((a,b)=>a-b);
  expect(events).toEqual([1,2]);
 }finally{await index.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
it('does not record results removed by the response byte budget and reports persistence failure',async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-recall-budget-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);const index=await SearchIndex.open(notes,['a'],join(root,'cache'));
 index.setRecallRecorder(createSearchRecallRecorder({store,scratchRoot:join(root,'scratch')}));
 try{
  for(let i=0;i<50;i++)await notes.write('a',{operation:'create',content:`Orchard evidence ${i}: `+'樹'.repeat(700)+` distinct location ${i}.`},`note-${i}`);
  const result=await index.search('a',{query:'orchard',limit:50,min_score:0},undefined,'bounded');expect(result.truncated).toBe(true);expect(result.recall_recorded).toBe(false);await index.flushRecalls();expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32768);
  expect(new Set(recalls(store,'a').map(value=>value.path))).toEqual(new Set(result.matches.map(value=>value.path)));
  index.setRecallRecorder(async()=>{throw new Error('Injected disk failure');});
  const failed=await index.search('a',{query:'orchard',limit:1,min_score:0},undefined,'failed');expect(failed.matches).toHaveLength(1);expect(failed.recall_recorded).toBe(false);await index.flushRecalls();expect(index.recallErrorCount()).toBe(1);
 }finally{await index.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
it('persists recall despite unrelated session ingestion after its snapshot was captured',async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-recall-ingestion-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);const index=await SearchIndex.open(notes,['a'],join(root,'cache'));
 const record=createSearchRecallRecorder({store,scratchRoot:join(root,'scratch')});
 index.setRecallRecorder(async request=>{
  await store.mutate(()=>({changes:new Map([['agents/a/.state/session-ingestion.md','unrelated ingestion']]),result:undefined}));
  return record(request);
 });
 try{
  await notes.write('a',{operation:'create',content:'Orchard recall during ingestion.'},'note');
  const result=await index.search('a',{query:'orchard',min_score:0},undefined,'during-ingestion');
  expect(result.matches).toHaveLength(1);await index.flushRecalls();
  expect(index.recallErrorCount()).toBe(0);expect(recalls(store,'a')).toHaveLength(1);
  expect(store.read('agents/a/.state/session-ingestion.md')).toBe('unrelated ingestion');
 }finally{await index.close();await store.close();await rm(root,{recursive:true,force:true});}
});
