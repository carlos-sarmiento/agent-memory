import * as api from '@oripoto/memory-client';
import { MarkdownStore,MemoryError,encodeRecord,decodeRecord,sha256,type Snapshot } from '@oripoto/memory-core';

/** Compaction checkpoint storage. Conversation history itself lives in AgentsView. */
export class SessionRepository {
  constructor(readonly store: MarkdownStore) {}
  flushCheckpoint(agent:string,session:string,timezone='UTC',snapshot:Snapshot=this.store.snapshot()) {
    api.agentId.parse(agent);api.sessionId.parse(session);
    const path=`agents/${agent}/.state/records/memory-flush-cursor/${sha256(session)}.md`;
    const bytes=snapshot.get(path);let flushed_seq=-1;
    if(bytes!==undefined){const record=decodeRecord(bytes);if(record.agent!==agent||record.namespace!=='memory-flush-cursor'||record.key!==session)throw new MemoryError('storage','Flush cursor identity mismatch');flushed_seq=api.flushCheckpointResponse.shape.flushed_seq.parse(record.value);}
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
    const field=(name:string)=>parts.find(part=>part.type===name)!.value;
    return {session_id:session,flushed_seq,daily_path:`memory/${field('year')}-${field('month')}-${field('day')}.md`};
  }
  async saveFlushCheckpoint(agent:string,input:Parameters<typeof api.flushCheckpointRequest.parse>[0],timezone='UTC') {
    const request=api.flushCheckpointRequest.parse(input);api.agentId.parse(agent);
    return this.store.mutate(snapshot=>{
      const prior=this.flushCheckpoint(agent,request.session_id,timezone,snapshot);const flushed_seq=Math.max(prior.flushed_seq,request.through_seq);
      const path=`agents/${agent}/.state/records/memory-flush-cursor/${sha256(request.session_id)}.md`;
      return {changes:new Map([[path,encodeRecord(agent,'memory-flush-cursor',request.session_id,flushed_seq)]]),result:{...prior,flushed_seq}};
    });
  }
}
