import { mkdtemp,rm,readFile,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { MarkdownStore } from '../../src/storage/store.js';
import { NoteRepository } from '../../src/storage/notes.js';
import { parseMarkdown } from '../../src/storage/markdown.js';
import { DreamWorkspace } from '../../src/dreaming/workspace.js';
import { withDreamSessionCorpus } from '../../src/dreaming/session-source.js';
import { withConsolidationSources } from '../../src/dreaming/consolidation-sources.js';
import { recordShortTermRecalls } from '../../src/upstream/short-term-promotion-record.js';
import { runShortTermDreamingPromotionIfTriggered } from '../../src/upstream/dreaming-controller.js';
import { resolveMemoryDeepDreamingConfig,MEMORY_DREAMING_SYSTEM_EVENT_TEXT } from '../../src/upstream/host/dreaming-config.js';
import { projectDocuments } from '../../src/search/projection.js';
const now=new Date('2026-09-06T12:00:00Z');
it('preserves delimiter-leading journal format and entry metadata through a scratch rewrite',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dream-journal-format-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let scratch:DreamWorkspace|undefined;
 try{
  for(const [index,content] of ['---\ntitle: Example\n---\nA fact.','---\nA horizontal rule.'].entries()){
   const agent=`a${index}`;const saved=await notes.write(agent,{operation:'create',content,tags:['journal']},`seed-${index}`,{now});const before=notes.read(agent,saved.path);
   scratch=await DreamWorkspace.create({scratchRoot:join(root,'scratch'),agent,store,now});
   await writeFile(join(scratch.root,saved.path),before.body+'\nDream appendix.\n');await scratch.commit();await scratch.close();scratch=undefined;
   const after=notes.read(agent,saved.path);expect(after.entryArtifact).toBe(true);expect(after.body).toBe(before.body+'\nDream appendix.\n');expect(after.entries[0]).toEqual(before.entries[0]);expect(after.entries[1]?.provenance.originClass).toBe('untrusted');
  }
 }finally{await scratch?.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
const pluginConfig={dreaming:{enabled:true,timezone:'UTC',phases:{light:{enabled:false},rem:{enabled:false},deep:{enabled:true}}}};
const logger={info(){},warn(){},error(){}};
async function seed(scratch:DreamWorkspace,path:string){
 const view=await readFile(join(scratch.root,path),'utf8');const line=view.split('\n').findIndex(line=>line==='Move backups to S3 Glacier.')+1;expect(line).toBeGreaterThan(0);
 for(let day=4;day<=6;day++)for(let query=0;query<3;query++)await recordShortTermRecalls({workspaceDir:scratch.root,query:`backup schedule ${query}`,nowMs:Date.parse(`2026-09-0${day}T12:00:00Z`),results:[{path,startLine:line,endLine:line,source:'memory',score:1,snippet:'Move backups to S3 Glacier.',provenance:{originClass:'agent',sessionKind:'interactive',observedAt:1}}]});
}
function run(scratch:DreamWorkspace,subagent?:Parameters<typeof runShortTermDreamingPromotionIfTriggered>[0]['subagent']){
 return withDreamSessionCorpus(scratch.root,[],()=>withConsolidationSources(()=>runShortTermDreamingPromotionIfTriggered({agentId:scratch.agent,workspaceDir:scratch.root,cleanedBody:MEMORY_DREAMING_SYSTEM_EVENT_TEXT,trigger:'cron',pluginConfig,cfg:{},config:resolveMemoryDeepDreamingConfig({pluginConfig}),nowMs:now.getTime(),logger,subagent})));
}
it('publishes a tagged promotion and replayable state while preserving foreign bytes and physical source lines',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dream-workspace-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let scratch:DreamWorkspace|undefined;
 try{
  const a=await notes.write('a',{operation:'create',content:'Move backups to S3 Glacier.',tags:['project-alpha']},'a',{sessionKind:'interactive',now});
  const b=await notes.write('b',{operation:'create',content:'Foreign source stays untouched.',tags:['project-beta']},'b',{sessionKind:'interactive',now});
  await store.mutate(snapshot=>({changes:new Map([[`agents/b/${b.path}`,null],[`agents/b/${a.path}`,snapshot.get(`agents/b/${b.path}`)!]]),result:undefined}));
  const foreign=[...store.snapshot()].filter(([path])=>path.startsWith('agents/b/'));const before=notes.read('a',a.path);
  scratch=await DreamWorkspace.create({scratchRoot:join(root,'scratch'),agent:'a',store,now});
  expect(await readFile(join(scratch.root,a.path),'utf8')).toBe(before.parserView);expect(before.parserView).not.toContain('project-alpha');
  await seed(scratch,a.path);const result=await run(scratch);expect(result.result).toMatchObject({applied:1,failed:0});
  await scratch.commit(result.plans);await scratch.close();
  const memory=notes.read('a','MEMORY.md');expect(memory.metadata.tags).toEqual(['project-alpha']);
  expect(projectDocuments([memory]).filter(chunk=>chunk.text.includes('Glacier')).every(chunk=>chunk.tags.includes('project-alpha')&&chunk.provenance.originClass==='agent')).toBe(true);
  expect([...store.snapshot()].filter(([path])=>path.startsWith('agents/b/'))).toEqual(foreign);
  expect(notes.read('a',a.path).content).toBe(before.content);
  scratch=await DreamWorkspace.create({scratchRoot:join(root,'scratch'),agent:'a',store,now});
  const replay=await run(scratch);expect(replay.result).toMatchObject({applied:0,failed:0});await scratch.commit(replay.plans);
  expect(notes.read('a','MEMORY.md').body).toBe(memory.body);
 }finally{await scratch?.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
it('keeps canonical writes available during inference and rejects the whole stale dream diff',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dream-race-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let scratch:DreamWorkspace|undefined;
 const entered=Promise.withResolvers<void>();const resume=Promise.withResolvers<void>();let running:ReturnType<typeof run>|undefined;
 try{
  const note=await notes.write('a',{operation:'create',content:'Move backups to S3 Glacier.'},'create',{now,sessionKind:'interactive'});
  scratch=await DreamWorkspace.create({scratchRoot:join(root,'scratch'),agent:'a',store,now});await seed(scratch,note.path);
  running=run(scratch,{complete:async()=>{entered.resolve();await resume.promise;return{text:'An invalid model rewrite'};}});
  await entered.promise;
  await notes.write('a',{operation:'append',path:note.path,expected_revision:note.revision,content:'A foreground edit during inference.'},'foreground',{now,sessionKind:'interactive'});
  resume.resolve();const result=await running;expect(result.result).toMatchObject({applied:1,failed:0});
  await expect(scratch.commit(result.plans)).rejects.toMatchObject({code:'conflict'});
  expect(()=>notes.read('a','MEMORY.md')).toThrow('does not exist');expect(notes.read('a',note.path).body).toContain('foreground edit');
 }finally{resume.resolve();await running?.catch(()=>{});await scratch?.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
it('retains compact frontmatter line counts when a dreaming block changes an ordinary note',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dream-lines-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let scratch:DreamWorkspace|undefined;
 try{
  const note=await notes.write('a',{operation:'create',path:'memory/2026-09-04.md',content:'First physical body line.'},'create',{now,sessionKind:'interactive'});
  const document=notes.read('a',note.path);const compact=`---\n${JSON.stringify(parseMarkdown(document.content).metadata)}\n---\n${document.body}`;
  await store.mutate(()=>({changes:new Map([[`agents/a/${note.path}`,compact]]),result:undefined}));
  scratch=await DreamWorkspace.create({scratchRoot:join(root,'scratch'),agent:'a',store,now});
  await writeFile(join(scratch.root,note.path),parseMarkdown(compact).parserView+'\n## Light Sleep\nGenerated block.\n');await scratch.commit();
  const updated=notes.read('a',note.path);expect(parseMarkdown(updated.content).prefixLines).toBe(3);expect(updated.parserView.split('\n')[3]).toBe('First physical body line.');expect(updated.metadata.provenance.originClass).toBe('untrusted');
 }finally{await scratch?.close();await store.close();await rm(root,{recursive:true,force:true});}
});
it('inherits both source and prior-entry tags only from the consolidation plan actually published',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dream-tags-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);let scratch:DreamWorkspace|undefined;
 try{
  const note=await notes.write('a',{operation:'create',content:'Move backups to S3 Glacier.',tags:['new-source']},'source',{now,sessionKind:'interactive'});
  const prior='- Move backups to S3 Glacier.';const retained=['- Keep database access limited.','- Review restore drills monthly.','- Use checksums for archives.','- Keep a second encrypted copy.'];
  await notes.write('a',{operation:'create',path:'MEMORY.md',content:[prior,...retained].join('\n'),tags:['prior-entry']},'prior',{now,sessionKind:'interactive'});
  scratch=await DreamWorkspace.create({scratchRoot:join(root,'scratch'),agent:'a',store,now});await seed(scratch,note.path);
  const {rankShortTermPromotionCandidates}=await import('../../src/upstream/short-term-promotion.js');const {buildPromotionRecallAnnotations}=await import('../../src/upstream/short-term-promotion-metadata.js');
  const [candidate]=await rankShortTermPromotionCandidates({workspaceDir:scratch.root,nowMs:now.getTime()});expect(candidate).toBeDefined();
  const resultEntry=`- ${candidate!.snippet} Source: ${candidate!.path}#L${candidate!.startLine}-L${candidate!.endLine} ${buildPromotionRecallAnnotations(candidate!)}`;
  const result=await run(scratch,{complete:async()=>({text:JSON.stringify({memory:[...retained,resultEntry].join('\n'),operations:[{candidateKey:candidate!.key,action:'merged',resultEntry,priorEntries:[prior]}]})})});
  expect(result.result).toMatchObject({applied:1,failed:0});expect(result.plans.length).toBeGreaterThan(0);await scratch.commit(result.plans);
  const memory=notes.read('a','MEMORY.md');expect(memory.body).toContain('## Consolidated Memory');
  expect(memory.entries.find(entry=>entry.key===candidate!.key)?.tags).toEqual(['new-source','prior-entry']);
 }finally{await scratch?.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
it('keeps generated session corpus ephemeral',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dream-corpus-tags-'));const store=await MarkdownStore.open(join(root,'repo'));let scratch:DreamWorkspace|undefined;
 try{
  scratch=await DreamWorkspace.create({scratchRoot:join(root,'scratch'),agent:'a',store,now});
  const {sha256}=await import('../../src/storage/markdown.js');const config={dreaming:{enabled:true,timezone:'UTC',phases:{light:{enabled:true},rem:{enabled:false},deep:{enabled:true}}}};
  const sessions=[{sessionId:'s',acknowledgedSeq:1,events:([0,1] as const).map(seq=>({seq,time:now.toISOString(),role:'user' as const,text:seq===0?'Owner prefers green tea at breakfast.':'Unknown source claims an unrelated preference.',source_digest:sha256(String(seq)),source_message_id:null,author_id:null,origin_class:seq===0?'owner' as const:'untrusted' as const,session_kind:'interactive' as const}))}];
  await withDreamSessionCorpus(scratch.root,sessions,()=>runShortTermDreamingPromotionIfTriggered({agentId:'a',workspaceDir:scratch!.root,cleanedBody:MEMORY_DREAMING_SYSTEM_EVENT_TEXT,trigger:'cron',pluginConfig:config,cfg:{},config:resolveMemoryDeepDreamingConfig({pluginConfig:config}),nowMs:now.getTime(),logger}));
  await scratch.commit();expect(store.read('agents/a/memory/.dreams/session-corpus/2026-09-06.md')).toBeUndefined();
 }finally{await scratch?.close();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
