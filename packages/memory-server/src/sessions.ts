import { z } from 'zod';
import * as api from '@oripoto/memory-client';
import { MarkdownStore,MemoryError,encodeRecord,decodeRecord,sha256,type Snapshot,type CanonicalSession } from '@oripoto/memory-core';
type TextEvent=z.infer<typeof api.sessionTextEvent>;
type SkipEvent=z.infer<typeof api.sessionSkipEvent>;
const metadata=z.strictObject({seq:z.number().int().nonnegative(),time:z.string().datetime(),role:z.enum(['user','assistant']),source_digest:api.revision,source_message_id:z.string().nullable(),author_id:z.string().nullable(),origin_class:z.enum(['owner','agent','system','untrusted']),session_kind:z.enum(['interactive','cron','heartbeat','subagent','unknown']),part_count:z.number().int().min(1).max(256)});
const stateSchema=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('skip'),event:api.sessionSkipEvent}),
 z.strictObject({kind:z.literal('text'),metadata,parts:z.record(z.string().regex(/^\d+$/),z.string())}),
]);
type EventState=z.infer<typeof stateSchema>;
const cursorSchema=z.strictObject({acknowledged_seq:z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),through_seq:z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER)});
function eventPath(agent:string,session:string,seq:number){return `agents/${agent}/.state/sessions/${sha256(session)}/${seq}.md`;}
function cursorPath(agent:string,session:string){return `agents/${agent}/.state/records/session-export-cursor/${sha256(session)}.md`;}
function complete(state:EventState){return state.kind==='skip'||Array.from({length:state.metadata.part_count},(_,index)=>String(index)).every(key=>Object.hasOwn(state.parts,key));}
export class SessionRepository{
 constructor(readonly store:MarkdownStore){}
 private read(agent:string,session:string,seq:number,snapshot:Snapshot):EventState|undefined{
  const bytes=snapshot.get(eventPath(agent,session,seq));if(bytes===undefined)return;
  const record=decodeRecord(bytes);if(record.agent!==agent||record.namespace!=='session-event'||record.key!==JSON.stringify([session,seq]))throw new MemoryError('storage','Session event identity mismatch');
  const state=stateSchema.parse(record.value);
  if((state.kind==='skip'?state.event.seq:state.metadata.seq)!==seq)throw new MemoryError('storage','Session sequence mismatch');
  if(state.kind==='text'&&Object.entries(state.parts).some(([key,text])=>String(Number(key))!==key||Number(key)>=state.metadata.part_count||!text.isWellFormed()||Buffer.byteLength(text)>65536))throw new MemoryError('storage','Invalid stored event segment');
  return state;
 }
 private cursorState(agent:string,session:string,snapshot:Snapshot){
  const bytes=snapshot.get(cursorPath(agent,session));if(bytes===undefined)return{acknowledged_seq:-1,through_seq:-1};
  const record=decodeRecord(bytes);if(record.agent!==agent||record.namespace!=='session-export-cursor'||record.key!==session)throw new MemoryError('storage','Session cursor identity mismatch');return cursorSchema.parse(record.value);
 }
 cursor(agent:string,session:string){api.agentId.parse(agent);api.sessionId.parse(session);return{session_id:session,acknowledged_seq:this.cursorState(agent,session,this.store.snapshot()).acknowledged_seq};}
 flushCheckpoint(agent:string,session:string,timezone='UTC',snapshot:Snapshot=this.store.snapshot()){
  api.agentId.parse(agent);api.sessionId.parse(session);
  const path=`agents/${agent}/.state/records/memory-flush-cursor/${sha256(session)}.md`;
  const bytes=snapshot.get(path);let flushed_seq=-1;
  if(bytes!==undefined){const record=decodeRecord(bytes);if(record.agent!==agent||record.namespace!=='memory-flush-cursor'||record.key!==session)throw new MemoryError('storage','Flush cursor identity mismatch');flushed_seq=z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER).parse(record.value);}
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  const field=(name:string)=>parts.find(part=>part.type===name)!.value;
  return {session_id:session,flushed_seq,daily_path:`memory/${field('year')}-${field('month')}-${field('day')}.md`};
 }
 async saveFlushCheckpoint(agent:string,input:z.input<typeof api.flushCheckpointRequest>,timezone='UTC'){
  const request=api.flushCheckpointRequest.parse(input);api.agentId.parse(agent);
  return this.store.mutate(snapshot=>{
   const prior=this.flushCheckpoint(agent,request.session_id,timezone,snapshot);
   const flushed_seq=Math.max(prior.flushed_seq,request.through_seq);
   return {changes:new Map([[`agents/${agent}/.state/records/memory-flush-cursor/${sha256(request.session_id)}.md`,encodeRecord(agent,'memory-flush-cursor',request.session_id,flushed_seq)]]),result:{...prior,flushed_seq}};
  });
 }
 async accept(agent:string,input:api.SessionEventsRequest){
  api.agentId.parse(agent);const request=api.sessionEventsRequest.parse(input);const session=request.session_id;
  return this.store.mutate(snapshot=>{
   const changes=new Map<string,string>();const staged=new Map<number,EventState>();
   for(const event of request.events){
    let existing=staged.get(event.seq)??this.read(agent,session,event.seq,snapshot);
    if('skipped_reason'in event){
     const state:EventState={kind:'skip',event};if(existing&&JSON.stringify(existing)!==JSON.stringify(state))throw new MemoryError('conflict','Session event identity reused with different content');existing=state;
    }else{
     const{text,part_index,...eventMetadata}=event;
     if(existing&&(existing.kind!=='text'||JSON.stringify(existing.metadata)!==JSON.stringify(eventMetadata)))throw new MemoryError('conflict','Session event identity reused with different metadata');
     const state=existing?.kind==='text'?structuredClone(existing):{kind:'text' as const,metadata:eventMetadata,parts:{} as Record<string,string>};
     if(Object.hasOwn(state.parts,String(part_index))&&state.parts[String(part_index)]!==text)throw new MemoryError('conflict','Session segment identity reused with different text');
     state.parts[String(part_index)]=text;existing=state;
    }
    staged.set(event.seq,existing);
   }
   for(const[seq,state]of staged)changes.set(eventPath(agent,session,seq),encodeRecord(agent,'session-event',JSON.stringify([session,seq]),state));
   const cursor=this.cursorState(agent,session,snapshot);cursor.through_seq=Math.max(cursor.through_seq,request.through_seq);
   while(cursor.acknowledged_seq<cursor.through_seq){const next=cursor.acknowledged_seq+1;const state=staged.get(next)??this.read(agent,session,next,snapshot);if(!state||!complete(state))break;cursor.acknowledged_seq=next;}
   changes.set(cursorPath(agent,session),encodeRecord(agent,'session-export-cursor',session,cursor));
   return{changes,result:{session_id:session,acknowledged_seq:cursor.acknowledged_seq}};
  });
 }
 /** Captures acknowledged originals from one immutable canonical generation. */
 corpus(agent:string,snapshot:Snapshot=this.store.snapshot()):CanonicalSession[]{
  api.agentId.parse(agent);const prefix=`agents/${agent}/.state/records/session-export-cursor/`;const sessions:CanonicalSession[]=[];
  for(const[path,bytes]of snapshot){
   if(!path.startsWith(prefix))continue;
   const record=decodeRecord(bytes);api.sessionId.parse(record.key);
   if(path!==cursorPath(agent,record.key))throw new MemoryError('storage','Session cursor path mismatch');
   const cursor=this.cursorState(agent,record.key,snapshot);
   sessions.push({sessionId:record.key,acknowledgedSeq:cursor.acknowledged_seq,events:this.events(agent,record.key,snapshot)});
  }
  return sessions.sort((a,b)=>a.sessionId.localeCompare(b.sessionId));
 }
 /** Controller-only original source view; generated corpus is maintained upstream. */
 events(agent:string,session:string,snapshot:Snapshot=this.store.snapshot()):Array<SkipEvent|Omit<TextEvent,'part_count'|'part_index'>>{
  const cursor=this.cursorState(agent,session,snapshot);const result:Array<SkipEvent|Omit<TextEvent,'part_count'|'part_index'>>=[];
  for(let seq=0;seq<=cursor.acknowledged_seq;seq++){
   const state=this.read(agent,session,seq,snapshot);if(!state||!complete(state))throw new MemoryError('storage','Acknowledged session source is missing');
   if(state.kind==='skip')result.push(state.event);
   else{const{part_count,...metadata}=state.metadata;result.push({...metadata,text:Array.from({length:part_count},(_,index)=>state.parts[String(index)]!).join('')});}
  }
  return result;
 }
}
