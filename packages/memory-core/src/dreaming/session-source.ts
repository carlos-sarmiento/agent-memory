import { redactSensitiveText,redactToolPayloadText } from '../upstream/host/redact.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { MemoryError } from '../errors.js';
import { sha256, provenanceSchema } from '../storage/markdown.js';
import { normalizeMemoryCoreWorkspaceKey } from './state.js';
import { normalizeSessionText, renderSessionExportLines } from '../upstream/host/session-render.js';
import type { SessionFileEntry, BuildSessionEntryOptions } from '../upstream/host/session-types.js';
import type { SessionTranscriptCorpusEntry } from '../upstream/host/session-corpus-types.js';

const eventSchema=z.strictObject({seq:z.number().int().nonnegative(),time:z.string().datetime(),role:z.enum(['user','assistant']),text:z.string().refine(value=>value.isWellFormed()&&Buffer.byteLength(value)<=16777216),source_digest:z.string().regex(/^[a-f0-9]{64}$/),source_message_id:z.string().nullable(),author_id:z.string().nullable(),origin_class:provenanceSchema.shape.originClass,session_kind:provenanceSchema.shape.sessionKind});
const skipSchema=z.strictObject({seq:z.number().int().nonnegative(),source_digest:z.string().regex(/^[a-f0-9]{64}$/),skipped_reason:z.enum(['non_message','non_text','generated','oversized'])});
export const canonicalSessionSchema=z.strictObject({sessionId:z.string().min(1),acknowledgedSeq:z.number().int().min(-1),events:z.array(z.union([eventSchema,skipSchema]))}).superRefine((session,ctx)=>{
 if(session.events.length!==session.acknowledgedSeq+1||session.events.some((event,i)=>event.seq!==i))ctx.addIssue({code:'custom',message:'Canonical session prefix is incomplete'});
});
export type CanonicalSession=z.infer<typeof canonicalSessionSchema>;
interface CorpusContext{active:boolean;agent:string;sources:Map<string,CanonicalSession>;entries:Map<string,SessionFileEntry>}
const contexts=new AsyncLocalStorage<CorpusContext>();
function current(agent?:string){const state=contexts.getStore();if(!state?.active||(agent!==undefined&&state.agent!==agent))throw new MemoryError('forbidden','Session corpus outside owning agent context');return state;}
/** Input must come from one canonical Markdown snapshot; never model tool arguments. */
export async function withDreamSessionCorpus<T>(workspace:string,sessions:CanonicalSession[],task:()=>Promise<T>):Promise<T>{
 const agent=normalizeMemoryCoreWorkspaceKey(workspace);const sources=new Map<string,CanonicalSession>();
 for(const input of sessions){const value=canonicalSessionSchema.parse(input);if(sources.has(value.sessionId))throw new MemoryError('storage','Duplicate canonical session');sources.set(value.sessionId,value);}
 const state:CorpusContext={active:true,agent,sources,entries:new Map()};
 return contexts.run(state,async()=>{try{return await task();}finally{state.active=false;}});
}
function sourceFor(path:string,options:BuildSessionEntryOptions){
 const state=current(options.agentId);if(!options.sessionId||options.storePath!=='canonical-markdown')throw new MemoryError('forbidden','Only canonical Markdown session sources are admitted');
 const source=state.sources.get(options.sessionId);if(!source||path!==sessionPath(state.agent,source.sessionId))throw new MemoryError('storage','Unknown canonical session source');return{state,source};
}
function activity(source:CanonicalSession){return source.events.reduce((latest,event)=>'time'in event?Math.max(latest,Date.parse(event.time)):latest,0);}
function sessionPath(agent:string,id:string){return `sessions/${agent}/${encodeURIComponent(id)}`;}
export function sessionPathForFile(_path:string):string{throw new MemoryError('forbidden','External session files are not admitted');}
export function loadMemorySessionMetadata(params:{agentId:string;sessionId:string;sessionKey?:string;storePath?:string}){
 const state=current(params.agentId);if(!state.sources.has(params.sessionId))return undefined;
 // agent-runtime event transport has no OpenClaw hook/channel policy metadata.
 return {hookExternalContentSource:null as string|null,channel:null as string|null,chatType:null as string|null};
}
export async function listSessionTranscriptCorpusEntriesForAgent(agent:string,_options?:{includeRetainedSqlite?:boolean}):Promise<SessionTranscriptCorpusEntry[]>{
 return [...current(agent).sources.values()].map(source=>({agentId:agent,sessionId:source.sessionId,sessionKey:source.sessionId,sessionFile:sessionPath(agent,source.sessionId),storePath:'canonical-markdown',transcriptSource:'sqlite' as const,artifactKind:'active-session' as const,sessionKind:source.events.some(event=>'session_kind' in event&&event.session_kind==='interactive')?'interactive' as const:source.events.find(event=>'session_kind' in event)?.session_kind??'unknown',updatedAtMs:activity(source),contentRevision:sha256(JSON.stringify(source))}));
}
export function statSessionEntrySync(path:string,options:BuildSessionEntryOptions={}){
 const {source}=sourceFor(path,options);return{absPath:path,path,mtimeMs:activity(source),size:Buffer.byteLength(JSON.stringify(source.events))};
}
export async function buildSessionEntry(path:string,options:BuildSessionEntryOptions={}):Promise<SessionFileEntry>{
 const{state,source}=sourceFor(path,options);const cached=state.entries.get(source.sessionId);if(cached)return structuredClone(cached);
 const content:string[]=[];const lineMap:number[]=[];const timestamps:number[]=[];const provenance:z.infer<typeof provenanceSchema>[]=[];
 for(const event of source.events){
  if('skipped_reason'in event)continue;
  // Interactive sessions can contain maintenance/descendant events. Those must
  // never become light-sleep evidence even though the session is discoverable.
  if(event.session_kind!=='interactive')continue;
  const text=redactSensitiveText(normalizeSessionText(redactToolPayloadText(event.text)),{mode:'tools'});if(!text)continue;
  const rendered=renderSessionExportLines(event.role==='user'?'User':'Assistant',text);
  const observedAt=Date.parse(event.time);
  content.push(...rendered);lineMap.push(...rendered.map(()=>event.seq+1));timestamps.push(...rendered.map(()=>observedAt));
  provenance.push(...rendered.map(()=>({originClass:event.origin_class,sessionKind:event.session_kind,observedAt})));
  if(event.seq%250===0)await new Promise<void>(resolve=>setImmediate(resolve));
 }
 const text=content.join('\n');const stat=statSessionEntrySync(path,options);
 const entry:SessionFileEntry={...stat,content:text,lineMap,messageTimestampsMs:timestamps,lineProvenance:provenance,sessionKind:'interactive',hash:sha256(text+'\n'+lineMap.join(',')+'\n'+timestamps.join(',')+'\n'+JSON.stringify(provenance)+'\n'+JSON.stringify({state:'absent'}))};
 state.entries.set(source.sessionId,entry);return structuredClone(entry);
}
