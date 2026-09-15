import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { sha256 } from '@oripoto/memory-core';
import { withDreamSessionCorpus,buildSessionEntry,listSessionTranscriptCorpusEntriesForAgent } from '../../memory-core/src/dreaming/session-source.js';
import { bindDreamWorkspace } from '../../memory-core/src/dreaming/state.js';
import { sessionIngestionSourceFromCorpus } from '../../memory-core/src/upstream/session-ingestion.js';
const event=(seq:number,text:string)=>({seq,time:'2026-09-06T01:00:00.000Z',role:'user' as const,text,source_digest:sha256(`source-${seq}`),source_message_id:`message-${seq}`,author_id:'human',origin_class:'owner' as const,session_kind:'interactive' as const});
it('preserves Unicode source mapping and taint while excluding maintenance and expired contexts',async()=>{
 const root=await mkdtemp(join(tmpdir(),'session-projection-'));const release=bindDreamWorkspace(root,'a');
 const first=event(0,'x'.repeat(799)+'😀'+'y'.repeat(20));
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
