import { resolve } from 'node:path';
import { KeyedAsyncQueue } from '../upstream/host/keyed-async-queue.js';
import { normalizeMemoryCoreWorkspaceKey, readMemoryCoreWorkspaceEntries, writeMemoryCoreWorkspaceEntry, deleteMemoryCoreWorkspaceEntry } from './state.js';
const queue = new KeyedAsyncQueue();
/** The upstream conditional operations are serialized against fresh Markdown values. */
export function createArtifactStore<T>(options: {workspaceDir:string;ownerId:string;namespace:string;maxEntries:number;overflowPolicy:'reject-new'}) {
 const workspaceDir = resolve(options.workspaceDir);
 normalizeMemoryCoreWorkspaceKey(workspaceDir);
 const params = { workspaceDir, namespace: 'memory-artifact-provenance' };
 const run = <R>(task:()=>Promise<R>) => queue.enqueue(workspaceDir,task);
 const entries = () => readMemoryCoreWorkspaceEntries<T>(params);
 return {
  lookup: (key:string) => run(async ()=>(await entries()).find(entry=>entry.key===key)?.value),
  entries: () => run(entries),
  update: (key:string, updater:(current:T|undefined)=>T|undefined) => run(async()=>{
   const records = await entries();
   const current = records.find(entry=>entry.key===key);
   const value = updater(current ? structuredClone(current.value) : undefined);
   // As in the upstream keyed store, undefined means no update, not deletion.
   if(value===undefined)return;
   if(!current&&records.length>=options.maxEntries)throw new Error('Artifact provenance capacity exceeded');
   await writeMemoryCoreWorkspaceEntry({...params,key,value});
  }),
  deleteIf: (key:string,predicate:(current:T)=>boolean) => run(async()=>{
   const current=(await entries()).find(entry=>entry.key===key);
   if(!current||!predicate(structuredClone(current.value)))return false;
   await deleteMemoryCoreWorkspaceEntry({...params,key});return true;
  }),
 };
}
