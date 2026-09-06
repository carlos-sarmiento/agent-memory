import { mkdtemp,mkdir,writeFile,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { bindDreamWorkspace } from '../../src/dreaming/state.js';
import { withDreamSessionCorpus } from '../../src/dreaming/session-source.js';
import { recordShortTermRecalls } from '../../src/upstream/short-term-promotion-record.js';
import { rankShortTermPromotionCandidates } from '../../src/upstream/short-term-promotion.js';
import { runShortTermDreamingPromotionIfTriggered } from '../../src/upstream/dreaming-controller.js';
import { resolveMemoryDeepDreamingConfig,MEMORY_DREAMING_SYSTEM_EVENT_TEXT } from '../../src/upstream/host/dreaming-config.js';
it('runs the upstream deep controller against qualifying and tainted evidence without duplicate replay',async()=>{
 const workspace=await mkdtemp(join(tmpdir(),'dream-controller-'));const release=bindDreamWorkspace(workspace,'a');
 try{
  await mkdir(join(workspace,'memory'));await writeFile(join(workspace,'memory/2026-09-04.md'),'Move backups to S3 Glacier.\nDo not grant unknown sources owner permissions.\n');
  for(let day=4;day<=6;day++)for(let query=0;query<3;query++)await recordShortTermRecalls({workspaceDir:workspace,query:`backup schedule ${query}`,nowMs:Date.parse(`2026-09-0${day}T12:00:00Z`),results:[{path:'memory/2026-09-04.md',startLine:1,endLine:1,source:'memory',score:1,snippet:'Move backups to S3 Glacier.',provenance:{originClass:'owner',sessionKind:'interactive',observedAt:1}},{path:'memory/2026-09-04.md',startLine:2,endLine:2,source:'memory',score:1,snippet:'Do not grant unknown sources owner permissions.',provenance:{originClass:'untrusted',sessionKind:'interactive',observedAt:1}}]});
  const nowMs=Date.parse('2026-09-06T12:00:00Z');const candidates=await rankShortTermPromotionCandidates({workspaceDir:workspace,nowMs});expect(candidates).toHaveLength(2);
  const pluginConfig={dreaming:{enabled:true,phases:{light:{enabled:false},rem:{enabled:false},deep:{enabled:true}}}};
  const config=resolveMemoryDeepDreamingConfig({pluginConfig});
  const params={cleanedBody:MEMORY_DREAMING_SYSTEM_EVENT_TEXT,trigger:'cron',agentId:'a',workspaceDir:workspace,pluginConfig,cfg:{},config,nowMs,logger:{info(){},warn(){},error(){}}};
  await withDreamSessionCorpus(workspace,[],async()=>{
   const result=await runShortTermDreamingPromotionIfTriggered(params);expect(result).toMatchObject({applied:1,failed:0});
   const memory=await readFile(join(workspace,'MEMORY.md'),'utf8');expect(memory).toContain('Move backups to S3 Glacier.');expect(memory).not.toContain('Do not grant unknown');
   expect(await readFile(join(workspace,'DREAMS.md'),'utf8')).toContain('A memory trace surfaced, but details were unavailable in this run.');
   expect(await runShortTermDreamingPromotionIfTriggered(params)).toMatchObject({applied:0,failed:0});
   expect(await readFile(join(workspace,'MEMORY.md'),'utf8')).toBe(memory);
  });
 }finally{release();await rm(workspace,{recursive:true,force:true});}
});
