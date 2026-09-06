import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { MemoryError } from '../errors.js';
import { normalizeMemoryCoreWorkspaceKey,readMemoryCoreWorkspaceEntries,writeMemoryCoreWorkspaceEntries } from './state.js';
const originSchema=z.strictObject({entryKey:z.string(),agentId:z.string(),sessionId:z.string(),sessionKey:z.string().nullable(),originClass:z.enum(['owner','agent','untrusted','system']),observedAt:z.number().finite()});
const tombstoneSchema=z.strictObject({sessionId:z.string(),agentId:z.string(),reason:z.string(),createdAt:z.number().finite()});
export type MemoryEntryOrigin=z.infer<typeof originSchema>;
type Tombstone=z.infer<typeof tombstoneSchema>;
interface OriginContext{active:boolean;workspace:string;agent:string;origins:Map<string,MemoryEntryOrigin>;tombstones:Map<string,Tombstone>}
const contexts=new AsyncLocalStorage<OriginContext>();
const originKey=(value:MemoryEntryOrigin)=>JSON.stringify([value.entryKey,value.agentId,value.sessionId]);
function context(agent:string){const current=contexts.getStore();if(!current||!current.active||current.agent!==agent)throw new MemoryError('forbidden','Origin operation outside owning agent workspace');return current;}
/** SQL-shaped synchronous provenance operations over staged canonical values. */
export async function withDreamOriginState<T>(workspace:string,task:()=>Promise<T>):Promise<T>{
 if(contexts.getStore()?.active&&contexts.getStore()?.workspace===workspace)return task();
 const agent=normalizeMemoryCoreWorkspaceKey(workspace);
 const origins=await readMemoryCoreWorkspaceEntries<unknown>({workspaceDir:workspace,namespace:'memory-entry-origins'});
 const tombstones=await readMemoryCoreWorkspaceEntries<unknown>({workspaceDir:workspace,namespace:'memory-session-tombstones'});
 const staged:OriginContext={active:true,workspace,agent,origins:new Map(),tombstones:new Map()};
 for(const entry of origins){const value=originSchema.parse(entry.value);if(value.agentId!==agent||entry.key!==originKey(value))throw new MemoryError('storage','Origin attribution mismatch');staged.origins.set(entry.key,value);}
 for(const entry of tombstones){const value=tombstoneSchema.parse(entry.value);if(value.agentId!==agent||entry.key!==value.sessionId)throw new MemoryError('storage','Tombstone attribution mismatch');staged.tombstones.set(entry.key,value);}
 return contexts.run(staged,async()=>{
  try {
  const result=await task();
  await writeMemoryCoreWorkspaceEntries({workspaceDir:workspace,namespace:'memory-entry-origins',entries:[...staged.origins].map(([key,value])=>({key,value}))});
  await writeMemoryCoreWorkspaceEntries({workspaceDir:workspace,namespace:'memory-session-tombstones',entries:[...staged.tombstones].map(([key,value])=>({key,value}))});
  return result;
  } finally { staged.active=false; }
 });
}
export function listMemoryEntryOrigins(params:{agentId:string;sessionIds?:readonly string[];entryKeys?:readonly string[]}):MemoryEntryOrigin[]{
 return [...context(params.agentId).origins.values()].filter(value=>(params.sessionIds===undefined||params.sessionIds.includes(value.sessionId))&&(params.entryKeys===undefined||params.entryKeys.includes(value.entryKey))).sort((a,b)=>a.entryKey.localeCompare(b.entryKey)||a.sessionId.localeCompare(b.sessionId)).map(value=>({...value}));
}
export function listMemorySessionTombstones(params:{agentId:string;sessionIds?:readonly string[]}):Tombstone[]{
 return [...context(params.agentId).tombstones.values()].filter(value=>params.sessionIds===undefined||params.sessionIds.includes(value.sessionId)).sort((a,b)=>a.sessionId.localeCompare(b.sessionId)).map(value=>({...value}));
}
export function recordMemoryEntryOrigins(params:{agentId:string;origins:readonly MemoryEntryOrigin[];entryKey?:string}):MemoryEntryOrigin[]{
 const current=context(params.agentId);const added:MemoryEntryOrigin[]=[];
 for(const source of params.origins){const value=originSchema.parse({...source,entryKey:params.entryKey??source.entryKey});if(value.agentId!==params.agentId)throw new MemoryError('forbidden','Memory entry origin belongs to another agent');const key=originKey(value);if(!current.origins.has(key)){current.origins.set(key,value);added.push({...value});}}
 return added;
}
export function recordMemorySessionTombstones(params:{agentId:string;sessionIds:readonly string[];reason?:string;createdAt?:number}):number{
 const current=context(params.agentId);let recorded=0;
 for(const sessionId of new Set(params.sessionIds))if(!current.tombstones.has(sessionId)){current.tombstones.set(sessionId,tombstoneSchema.parse({sessionId,agentId:params.agentId,reason:params.reason??'forgotten',createdAt:params.createdAt??Date.now()}));recorded++;}
 return recorded;
}
export function deleteMemoryEntryOrigins(params:{agentId:string;entryKeys:readonly string[];sessionIds?:readonly string[]}):number{
 const current=context(params.agentId);let deleted=0;
 for(const value of listMemoryEntryOrigins(params))if(current.origins.delete(originKey(value)))deleted++;
 return deleted;
}

export async function pruneMemoryEntryOrigins(params:{workspaceDir:string;agentIds:readonly string[];entryKeys:Iterable<string>;retainedEntryKeys:ReadonlySet<string>}):Promise<void>{
 const {readFile}=await import('node:fs/promises');const {join}=await import('node:path');
 const {extractPromotionKeys}=await import('../upstream/short-term-promotion-memory-write.js');
 const retained=new Set(params.retainedEntryKeys);
 // The shared service has one canonical generation. Keep lineage referenced by
 // its curated file or either diary spelling, independently of SQLite presence.
 for(const path of ['MEMORY.md','DREAMS.md','dreams.md']){
  try{for(const key of extractPromotionKeys(await readFile(join(params.workspaceDir,path),'utf8')))retained.add(key);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
 const removed=[...new Set(params.entryKeys)].filter(key=>!retained.has(key));
 for(const agentId of new Set(params.agentIds))deleteMemoryEntryOrigins({agentId,entryKeys:removed});
}
