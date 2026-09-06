import { mkdtemp,mkdir,writeFile,rm,cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { bindDreamWorkspace } from '../../src/dreaming/state.js';
import { recordMemorySessionTombstones,listMemoryEntryOrigins } from '../../src/dreaming/origins.js';
import { withMemoryWorkspaceLock } from '../../src/upstream/memory-workspace-lock.js';
import { recordShortTermRecalls,readShortTermRecallEntries } from '../../src/upstream/short-term-promotion-record.js';
import { isConsolidationCandidateEligible,isPromotionOriginBlocked } from '../../src/upstream/dreaming-consolidation-candidates.js';
import { rankShortTermPromotionCandidates } from '../../src/upstream/short-term-promotion.js';
it('retains repeated recall signals and conservative origin merging across a Markdown relocation',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-recall-'));const workspace=join(root,'a');await mkdir(join(workspace,'memory'),{recursive:true});let release=bindDreamWorkspace(workspace,'a');
 const note='memory/2026-09-06.md';await writeFile(join(workspace,note),'Move backups to S3 Glacier.\n');
 const result={path:note,startLine:1,endLine:1,source:'memory' as const,score:0.96,snippet:'Move backups to S3 Glacier.',provenance:{originClass:'owner' as const,sessionKind:'interactive' as const,observedAt:1}};
 try{
  await Promise.all(Array.from({length:30},(_,index)=>recordShortTermRecalls({workspaceDir:workspace,query:`backup query ${index}`,results:[result],nowMs:Date.parse(`2026-09-0${4+index%3}T12:00:00Z`)})));
  const before=await readShortTermRecallEntries({workspaceDir:workspace});expect(before).toHaveLength(1);expect(before[0]!.recallCount).toBe(30);expect(before[0]!.recallDays).toHaveLength(3);
  release();const clone=join(root,'clone');await cp(workspace,clone,{recursive:true});release=bindDreamWorkspace(clone,'a');
  expect(await readShortTermRecallEntries({workspaceDir:clone})).toEqual(before);
  await recordShortTermRecalls({workspaceDir:clone,query:'tainted source',results:[{...result,provenance:{...result.provenance,originClass:'untrusted'}}]});
  const ranked=await rankShortTermPromotionCandidates({workspaceDir:clone,minScore:0,minRecallCount:0,minUniqueQueries:0});
  expect(ranked).toHaveLength(1);expect(isPromotionOriginBlocked(ranked[0]!)).toBe(true);expect(isConsolidationCandidateEligible(ranked[0]!)).toBe(false);
 }finally{release();await rm(root,{recursive:true,force:true});}
},30000);
it('reserves origin lineage before state publication and rejects tombstoned session evidence',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-origin-'));await mkdir(join(root,'memory'));const release=bindDreamWorkspace(root,'a');await writeFile(join(root,'memory/2026-09-06.md'),'Session fact.\n');
 const result={path:'memory/2026-09-06.md',startLine:1,endLine:1,source:'memory' as const,score:1,snippet:'Session fact.',sessionOrigin:{agentId:'a',sessionId:'s'},provenance:{originClass:'owner' as const,sessionKind:'interactive' as const,observedAt:1}};
 try{
  await recordShortTermRecalls({workspaceDir:root,query:'first',results:[result]});
  await withMemoryWorkspaceLock(root,async()=>{
   expect(listMemoryEntryOrigins({agentId:'a'})).toHaveLength(1);
   expect(()=>listMemoryEntryOrigins({agentId:'b'})).toThrow('owning agent');
   recordMemorySessionTombstones({agentId:'a',sessionIds:['s']});
  });
  await recordShortTermRecalls({workspaceDir:root,query:'second',results:[result]});
  expect((await readShortTermRecallEntries({workspaceDir:root}))[0]!.recallCount).toBe(1);
 }finally{release();await rm(root,{recursive:true,force:true});}
});
it('reloads provenance when a detached task outlives its inherited lock scope',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-origin-scope-'));const release=bindDreamWorkspace(root,'a');
 const {recordMemoryEntryOrigins}=await import('../../src/dreaming/origins.js');
 const gate=Promise.withResolvers<void>();let detached:Promise<void>|undefined;
 const origin=(key:string)=>({entryKey:key,agentId:'a',sessionId:'s',sessionKey:null,originClass:'owner' as const,observedAt:1});
 try{
  await withMemoryWorkspaceLock(root,async()=>{
   recordMemoryEntryOrigins({agentId:'a',origins:[origin('first')]});
   detached=(async()=>{await gate.promise;await withMemoryWorkspaceLock(root,async()=>{expect(listMemoryEntryOrigins({agentId:'a'})).toHaveLength(2);recordMemoryEntryOrigins({agentId:'a',origins:[origin('third')]});});})();
  });
  await withMemoryWorkspaceLock(root,async()=>{recordMemoryEntryOrigins({agentId:'a',origins:[origin('second')]});});
  gate.resolve();await detached;
  await withMemoryWorkspaceLock(root,async()=>{expect(listMemoryEntryOrigins({agentId:'a'})).toHaveLength(3);});
 }finally{gate.resolve();await detached?.catch(()=>{});release();await rm(root,{recursive:true,force:true});}
});
