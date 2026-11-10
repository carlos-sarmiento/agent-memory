import { mkdtemp, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
// Exercise compiled worker and client together, as shipped.
import { SearchIndex } from '../../dist/search/index.js';
import { MarkdownStore } from '../../dist/storage/store.js';
import { NoteRepository } from '../../dist/storage/notes.js';
import { renderMarkdown } from '../../dist/storage/markdown.js';
import { randomUUID } from 'node:crypto';
import { projectDocuments } from '../../src/search/projection.js';

// Indexes 10,000 notes twice (26-30 s on an idle host), so this test keeps a deliberate 120 s budget.
it('scopes both paths before top-k across 10 agents and 10,000 canonical notes, then rebuilds a relocated Markdown clone',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-search-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);
 const agents=Array.from({length:10},(_,i)=>`agent${i}`);let index: SearchIndex|undefined;let restored:MarkdownStore|undefined;
 const embeddings={identity:'synthetic-recorded-v1',async embed(texts:string[]){return texts.map(text=>text.includes('needle')?[0.6,0.8]:[1,0]);}};
 try {
  const changes=new Map<string,string>();
  for(const agent of agents)for(let n=0;n<1000;n++){
   const target=n===999;const path=`agents/${agent}/memory/2026-09-06-${n}.md`;
   changes.set(path,renderMarkdown({schema_version:1,id:randomUUID(),agent_id:agent,tags:target?['project:rare','topic:needle']:[],created_at:'2026-09-06T00:00:00.000Z',updated_at:'2026-09-06T00:00:00.000Z',provenance:{originClass:'owner',sessionKind:'interactive',observedAt:1788652800000}},target?`needle ${agent} sparse match.`:`global ${agent} distracting stronger candidate ${n}.`));
  }
  await store.mutate(()=>({changes,result:null}));
  index=await SearchIndex.open(notes,agents,join(root,'cache'),embeddings);
  const own=await index.search('agent0',{query:'global',tags:['topic:needle','project:rare'],min_score:0});
  expect(own.matches).toHaveLength(1);expect(own.matches[0]?.agent_id).toBe('agent0');expect(own.mode).toBe('hybrid');
  const foreign=await index.search('agent0',{query:'global',agents:['agent9'],tags:['project:rare'],min_score:0});
  expect(foreign.matches).toHaveLength(1);expect(foreign.matches[0]?.agent_id).toBe('agent9');
  const all=await index.search('agent0',{query:'global',agents:'all',tags:['project:rare','topic:needle'],limit:50,min_score:0});
  expect(all.matches).toHaveLength(10);expect(new Set(all.matches.map(match=>match.agent_id)).size).toBe(10);
  const and=await index.search('agent0',{query:'global',agents:'all',tags:['project:rare','missing'],limit:50});expect(and.matches).toEqual([]);
  await index.close();index=undefined;await store.close();
  await cp(join(root,'repo'),join(root,'clone'),{recursive:true});await rm(join(root,'cache'),{recursive:true});
  restored=await MarkdownStore.open(join(root,'clone'));index=await SearchIndex.open(new NoteRepository(restored),agents,join(root,'cache'),embeddings);
  const rebuilt=(await index.search('agent0',{query:'global',tags:['topic:needle','project:rare'],min_score:0})).matches;
  expect(rebuilt.map(({score,...match})=>match)).toEqual(own.matches.map(({score,...match})=>match));
  expect(rebuilt[0]!.score).toBeCloseTo(own.matches[0]!.score,4);
 }finally{await index?.close();await restored?.close();await store.close();await rm(root,{recursive:true,force:true});}
},120000);

it('keeps same-line chunks distinct and enforces curated per-entry tags on body and exact-path recall',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-search-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let index:SearchIndex|undefined;
 try{
  const first=await notes.write('a',{operation:'create',path:'MEMORY.md',content:'- Alpha orchard.',tags:['alpha']},'one');
  await notes.write('a',{operation:'append',path:'MEMORY.md',content:'- Beta orchard.',tags:['beta'],expected_revision:first.revision},'two');
  index=await SearchIndex.open(notes,['a'],join(root,'cache'));
  for(const query of ['orchard','MEMORY.md']){
   const response=await index.search('a',{query,tags:['beta']});
   expect(response.matches).toHaveLength(1);expect(response.matches[0]?.snippet).toContain('Beta');expect(response.matches[0]?.tags).toEqual(['beta']);
  }
  const note=await notes.write('a',{operation:'create',content:'unique orchid '.repeat(500)},'long');await index.reindex();
  const response=await index.search('a',{query:'orchid',limit:50,min_score:0});
  expect(response.matches.filter(match=>match.path===note.path).length).toBeGreaterThan(1);
  expect(new Set(response.matches.map(match=>`${match.start_line}:${match.end_line}`)).size).toBeLessThan(response.matches.length);
  await notes.delete('a',note.path,note.revision,'delete');await index.reindex();expect((await index.search('a',{query:'orchid'})).matches).toEqual([]);
 }finally{await index?.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);

it.each(['keyword','hybrid'] as const)('removes preview padding before truncation while preserving source lines (%s)',async(mode)=>{
 const root=await mkdtemp(join(tmpdir(),'memory-search-padding-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let index:SearchIndex|undefined;
 const text='    paddingneedle();  \n\nSecond paragraph.';
 try{
  const saved=await notes.write('a',{operation:'create',path:'memory/2026-09-06.md',content:'\n'.repeat(800)+text+'\n'.repeat(800)},'padding');
  const before=notes.read('a',saved.path);const source=projectDocuments([before]).find(chunk=>chunk.text.includes('paddingneedle'))!;
  expect(source.text.indexOf('paddingneedle')).toBeGreaterThan(700);
  const embeddings=mode==='hybrid'?{identity:'synthetic-padding-v1',async embed(texts:string[]){return texts.map(()=>[1,0]);}}:undefined;
  index=await SearchIndex.open(notes,['a'],join(root,'cache'),embeddings);
  for(const query of ['paddingneedle','memory/2026-09-06.md']){
   const response=await index.search('a',{query,min_score:0});
   expect(response.mode).toBe(mode);expect(response.matches).toHaveLength(1);
   expect(response.matches[0]).toMatchObject({snippet:text,start_line:source.startLine,end_line:source.endLine,id:saved.id,revision:saved.revision,tags:[]});
  }
  expect(notes.read('a',saved.path).content).toBe(before.content);
 }finally{await index?.close();await store.close();await rm(root,{recursive:true,force:true});}
});

it('preserves chunk identity through hybrid spare-capacity selection without collapsing identical ranges',async()=>{
 const {mergeHybridResults,selectHybridSearchResults}=await import('../../src/upstream/memory/hybrid.js');
 const base={path:'memory/topic.md',startLine:1,endLine:1,source:'memory',snippet:'shared source range'};
 const keyword=[{...base,id:'first',textScore:0.9},{...base,id:'second',textScore:0.1}];
 const merged=await mergeHybridResults({preserveChunkIdentity:true,vector:[],keyword,vectorWeight:0,textWeight:1});
 const selected=selectHybridSearchResults({preserveChunkIdentity:true,merged,keyword,maxResults:2,minScore:0.5});
 expect(selected.map(hit=>hit.id)).toEqual(['first','second']);
});
it('rebuilds a coherent generation when a live provider changes dimensions during query embedding',async()=>{
 const {HttpEmbeddings}=await import('../../dist/search/embeddings.js');
 const root=await mkdtemp(join(tmpdir(),'memory-search-dimensions-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let index:SearchIndex|undefined;let dimensions=2;
 const embeddings=new HttpEmbeddings({baseUrl:'http://provider/v1',token:'explicit',model:'same-model',fetch:async(_url,request)=>Response.json({data:JSON.parse(String(request?.body)).input.map((_text:string,index:number)=>({index,embedding:Array(dimensions).fill(1)}))})});
 try{
  await notes.write('a',{operation:'create',content:'An orchard has apple trees.'},'note');
  index=await SearchIndex.open(notes,['a'],join(root,'cache'),embeddings);
  const before=await index.search('a',{query:'orchard',min_score:0});expect(before.mode).toBe('hybrid');
  dimensions=3;
  const after=await index.search('a',{query:'apple trees',min_score:0});expect(['keyword','hybrid']).toContain(after.mode);expect(after.matches).toHaveLength(1);await index.reindex();const rebuilt=await index.search('a',{query:'apple trees',min_score:0});expect(rebuilt.mode).toBe('hybrid');expect(rebuilt.generation).not.toBe(before.generation);
  expect((await index.search('a',{query:'orchard',min_score:0})).generation).toBe(rebuilt.generation);
 }finally{await index?.close();await store.close();await rm(root,{recursive:true,force:true});}
});
