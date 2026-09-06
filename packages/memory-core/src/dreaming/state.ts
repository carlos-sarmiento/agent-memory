import { resolve, dirname } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { encodeRecord, decodeRecord, sha256, agentIdSchema } from '../storage/markdown.js';
import { safePath } from '../storage/paths.js';
import { atomicWrite,durableRemove } from '../storage/atomic.js';
import { MemoryError } from '../errors.js';
const workspaces=new Map<string,string>();
/** Only private scratch copies may be bound. The controller commits their diff. */
export function bindDreamWorkspace(workspaceDir:string,agent:string){
 agentIdSchema.parse(agent);const key=resolve(workspaceDir);if(workspaces.has(key))throw new Error('Dream workspace already bound');workspaces.set(key,agent);return()=>workspaces.delete(key);
}
function identity(workspaceDir:string){const agent=workspaces.get(resolve(workspaceDir));if(!agent)throw new MemoryError('forbidden','Unbound dream workspace');return agent;}
export function normalizeMemoryCoreWorkspaceKey(workspaceDir:string){return identity(workspaceDir);}
export function memoryCoreWorkspaceStateKey(workspaceDir:string){return sha256(identity(workspaceDir));}
export function memoryCoreStateReference(namespace:string,workspaceDir:string){return `markdown-state:${identity(workspaceDir)}/${namespace}`;}
function directory(namespace:string){if(!/^[a-z0-9][a-z0-9_-]*$/.test(namespace))throw new MemoryError('validation','Invalid dreaming state namespace');return `.state/records/${namespace}`;}
interface WorkspaceParams{namespace:string;workspaceDir:string}
export async function readMemoryCoreWorkspaceEntries<T>(params:WorkspaceParams):Promise<Array<{key:string;value:T}>>{
 const agent=identity(params.workspaceDir);const dir=dirname(await safePath(params.workspaceDir,directory(params.namespace)+'/.path-check'));let files;
 try{files=await readdir(dir,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
 const entries:Array<{key:string;value:T}>=[];
 for(const file of files){if(!file.isFile()||!file.name.endsWith('.md'))throw new MemoryError('storage','Invalid dreaming state entry');const record=decodeRecord(await readFile(await safePath(params.workspaceDir,`${directory(params.namespace)}/${file.name}`),'utf8'));
  if(record.agent!==agent||record.namespace!==params.namespace||file.name!==sha256(record.key)+'.md')throw new MemoryError('storage','Dreaming state identity mismatch');entries.push({key:record.key,value:record.value as T});}
 return entries;
}
export async function writeMemoryCoreWorkspaceEntry<T>(params:WorkspaceParams&{key:string;value:T}){
 const agent=identity(params.workspaceDir);const path=await safePath(params.workspaceDir,`${directory(params.namespace)}/${sha256(params.key)}.md`,true);await atomicWrite(path,encodeRecord(agent,params.namespace,params.key,params.value));
}
export async function deleteMemoryCoreWorkspaceEntry(params:WorkspaceParams&{key:string}){
 identity(params.workspaceDir);await durableRemove(await safePath(params.workspaceDir,`${directory(params.namespace)}/${sha256(params.key)}.md`));
}
export async function writeMemoryCoreWorkspaceEntries<T>(params:WorkspaceParams&{entries:Array<{key:string;value:T}>}){
 const previous=await readMemoryCoreWorkspaceEntries(params);const keys=new Set(params.entries.map(entry=>entry.key));
 for(const entry of params.entries)await writeMemoryCoreWorkspaceEntry({...params,...entry});
 for(const entry of previous)if(!keys.has(entry.key))await deleteMemoryCoreWorkspaceEntry({...params,key:entry.key});
}
export async function clearMemoryCoreWorkspaceNamespace(params:WorkspaceParams){await writeMemoryCoreWorkspaceEntries({...params,entries:[]});}
