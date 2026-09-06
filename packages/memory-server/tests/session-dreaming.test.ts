import { mkdtemp, mkdir, rm, cp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { MarkdownStore,sha256 } from '@oripoto/memory-core';
import { withDreamSessionCorpus,buildSessionEntry,listSessionTranscriptCorpusEntriesForAgent } from '../../memory-core/src/dreaming/session-source.js';
import { bindDreamWorkspace } from '../../memory-core/src/dreaming/state.js';
import { readShortTermRecallEntries } from '../../memory-core/src/upstream/short-term-promotion-record.js';
import { sessionIngestionSourceFromCorpus,scanSessionIngestionSource,readSessionIngestionState } from '../../memory-core/src/upstream/session-ingestion.js';
import { runDreamingSweepPhases } from '../../memory-core/src/upstream/dreaming-phases.js';
import { SessionRepository } from '../src/sessions.js';
const event=(seq:number,text:string)=>({seq,time:'2026-09-06T01:00:00.000Z',role:'user' as const,text,source_digest:sha256(`source-${seq}`),source_message_id:`message-${seq}`,author_id:'human',origin_class:'owner' as const,session_kind:'interactive' as const,part_index:0,part_count:1});
it('feeds acknowledged Markdown originals into upstream capped ingestion and light/REM phases after relocation',async()=>{
 const root=await mkdtemp(join(tmpdir(),'canonical-dream-'));let store=await MarkdownStore.open(join(root,'repo'));let repo=new SessionRepository(store);
 const workspace=join(root,'scratch');await mkdir(workspace);const release=bindDreamWorkspace(workspace,'a');
 try{
  const events=Array.from({length:84},(_,seq)=>event(seq,`Owner prefers backup schedule number ${seq} for project Alpha.`));
  await repo.accept('a',{session_id:'channel / one',through_seq:85,events:[...events,{seq:84,source_digest:sha256('generated'),skipped_reason:'generated'},{...event(85,'not complete'),part_count:2}]});
  const original=repo.corpus('a');expect(original[0]!.acknowledgedSeq).toBe(84);expect(repo.corpus('b')).toEqual([]);
  await store.close();await cp(join(root,'repo'),join(root,'clone'),{recursive:true});store=await MarkdownStore.open(join(root,'clone'));repo=new SessionRepository(store);
  expect(repo.corpus('a')).toEqual(original);
  await withDreamSessionCorpus(workspace,repo.corpus('a'),async()=>{
   const entries=await listSessionTranscriptCorpusEntriesForAgent('a');expect(entries).toHaveLength(1);
   await expect(listSessionTranscriptCorpusEntriesForAgent('b')).rejects.toThrow('owning agent');
   const source=sessionIngestionSourceFromCorpus(entries[0]!)!;expect(source.sessionPath).toBe('sessions/a/channel%20%2F%20one');
   const built=await buildSessionEntry(source.absolutePath,source.buildOptions);expect(built.lineMap).toEqual(Array.from({length:84},(_,i)=>i+1));
   expect(built.lineProvenance.every(p=>p.originClass==='owner')).toBe(true);
   const first=await scanSessionIngestionSource({source,seenMessages:{},maxCandidates:80,classifyDay:()=> 'include'});expect(first.candidates).toHaveLength(80);
   const second=await scanSessionIngestionSource({source,previous:first.fileState,seenMessages:{[source.scope]:first.candidates.map(c=>c.hash)},maxCandidates:80,classifyDay:()=> 'include'});expect(second.candidates).toHaveLength(4);
   const phase={agentId:'a',workspaceDir:workspace,cfg:{},pluginConfig:{dreaming:{enabled:true,timezone:'UTC',storage:{mode:'both',separateReports:true},phases:{light:{enabled:true,limit:20,lookbackDays:2},rem:{enabled:false,limit:20,lookbackDays:2}}}},logger:{info(){},warn(){},error(){}},nowMs:Date.parse('2026-09-06T12:00:00Z')};
   await runDreamingSweepPhases(phase);
   const state=await readSessionIngestionState(workspace);expect(Object.values(state.seenMessages).flat()).toHaveLength(80);
   phase.pluginConfig.dreaming.phases.rem.enabled=true;
   await runDreamingSweepPhases(phase);
   expect(Object.values((await readSessionIngestionState(workspace)).seenMessages).flat()).toHaveLength(84);
   const recalls=await readShortTermRecallEntries({workspaceDir:workspace});expect(recalls.length).toBeGreaterThan(0);expect(recalls.every(r=>r.provenance?.originClass==='owner')).toBe(true);
   const corpus=await readFile(join(workspace,'memory/.dreams/session-corpus/2026-09-06.md'),'utf8');expect(corpus).not.toContain('not complete');
  });
 }finally{release();await store.close();await rm(root,{recursive:true,force:true});}
},30000);
it('preserves Unicode source mapping and taint while excluding maintenance and expired contexts',async()=>{
 const root=await mkdtemp(join(tmpdir(),'session-projection-'));const release=bindDreamWorkspace(root,'a');
 const {part_index,part_count,...first}=event(0,'x'.repeat(799)+'😀'+'y'.repeat(20));
 let detached:(()=>Promise<unknown>)|undefined;
 try{
  await withDreamSessionCorpus(root,[{sessionId:'s',acknowledgedSeq:3,events:[{...first,origin_class:'untrusted'},{...first,seq:1,text:'A maintenance fact must stay excluded.',session_kind:'heartbeat'},{seq:2,source_digest:sha256('skip'),skipped_reason:'generated'},{...first,seq:3,text:'OPENAI_API_KEY=sk-1234567890abcdef'}]}],async()=>{
   const [entry]=await listSessionTranscriptCorpusEntriesForAgent('a');const source=sessionIngestionSourceFromCorpus(entry!)!;
   const projected=await buildSessionEntry(source.absolutePath,source.buildOptions);
   expect(projected.content.isWellFormed()).toBe(true);expect(projected.lineMap).toEqual([1,1,4]);expect(projected.lineProvenance.map(p=>p.originClass)).toEqual(['untrusted','untrusted','owner']);
   expect(projected.content).not.toContain('maintenance');
   expect(projected.content).not.toContain('OPENAI_API_KEY=sk-1234567890abcdef');
   expect(projected.content).toContain('OPENAI_API_KEY=***');
   const delayed=Promise.withResolvers<void>();
   const retained=(async()=>{await delayed.promise;return listSessionTranscriptCorpusEntriesForAgent('a');})();
   detached=async()=>{delayed.resolve();return retained;};
  });
  await expect(detached!()).rejects.toThrow('owning agent context');
  await expect(withDreamSessionCorpus(root,[{sessionId:'s',acknowledgedSeq:2,events:[first]}],async()=>{})).rejects.toThrow('prefix is incomplete');
 }finally{release();await rm(root,{recursive:true,force:true});}
});
