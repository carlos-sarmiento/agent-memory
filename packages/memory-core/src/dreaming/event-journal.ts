import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeMemoryCoreWorkspaceKey } from './state.js';
import { decodeRecord, encodeRecord, sha256 } from '../storage/markdown.js';
import { MemoryError } from '../errors.js';
export const eventJournalScope=new AsyncLocalStorage<string>();
export function resolveWorkspaceStateIdentity(workspace:string){return{workspacePath:normalizeMemoryCoreWorkspaceKey(workspace)};}
interface Entry {key:string;value:unknown;createdAt:number}
function workspace(){const root=eventJournalScope.getStore();if(!root)throw new MemoryError('forbidden','Event journal requires a bound private workspace');normalizeMemoryCoreWorkspaceKey(root);return root;}
function directory(namespace:string){if(!['memory-host.events','memory-host.event-cursors'].includes(namespace))throw new MemoryError('forbidden','Unsupported event namespace');return `.state/records/${namespace}`;}
function safe(relative:string,parents=false){
 let path=workspace();const parts=relative.split('/');
 for(const[index,part]of parts.entries()){
  if(!part||part==='..'||part==='.'||part.includes('\\'))throw new MemoryError('forbidden','Invalid event journal path');path=join(path,part);
  try{const info=lstatSync(path);if(info.isSymbolicLink()||(index<parts.length-1?!info.isDirectory():!info.isFile()))throw new MemoryError('forbidden','Invalid event journal file');}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;if(parents&&index<parts.length-1)mkdirSync(path);}
 }
 return path;
}
function entries(namespace:string):Entry[]{
 const base=directory(namespace);let names:string[];
 try{const probe=safe(`${base}/probe.md`);names=readdirSync(dirname(probe));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
 return names.map(name=>{
  if(!name.endsWith('.md'))throw new MemoryError('storage','Unexpected event journal file');
  const record=decodeRecord(readFileSync(safe(`${base}/${name}`),'utf8'));const value=record.value as {value:unknown;createdAt:number};
  if(record.agent!==normalizeMemoryCoreWorkspaceKey(workspace())||record.namespace!==namespace||name!==sha256(record.key)+'.md'||!Number.isFinite(value.createdAt))throw new MemoryError('storage','Invalid event journal identity');
  return {key:record.key,value:value.value,createdAt:value.createdAt};
 });
}
function syncDirectory(path:string){const descriptor=openSync(path,'r');try{fsyncSync(descriptor);}finally{closeSync(descriptor);}}
function save(namespace:string,entry:Entry){
 const path=safe(`${directory(namespace)}/${sha256(entry.key)}.md`,true);const temporary=join(dirname(path),`.${randomUUID()}.tmp`);
 const fd=openSync(temporary,'wx',0o600);
 try{writeFileSync(fd,encodeRecord(normalizeMemoryCoreWorkspaceKey(workspace()),namespace,entry.key,{value:entry.value,createdAt:entry.createdAt}));fsyncSync(fd);}finally{closeSync(fd);}
 renameSync(temporary,path);syncDirectory(dirname(path));
}
export function pluginStateEntriesInKeyRange(params:{pluginId:string;namespace:string;keyStartInclusive:string;keyEndExclusive:string;limit:number;order:'desc'|'asc';env?:NodeJS.ProcessEnv}){
 if(params.pluginId!=='memory-core')throw new MemoryError('forbidden','Invalid event plugin');
 return entries(params.namespace).filter(entry=>entry.key>=params.keyStartInclusive&&entry.key<params.keyEndExclusive).sort((a,b)=>(a.key<b.key?-1:a.key>b.key?1:0)*(params.order==='desc'?-1:1)).slice(0,params.limit);
}
export function registerPluginStateSyncSequencedJournalEntry(params:{pluginId:string;cursorOptions:{namespace:string;maxEntries:number;env?:NodeJS.ProcessEnv};cursorKey:string;journalOptions:{namespace:string;maxEntries:number;env?:NodeJS.ProcessEnv};initialSequence:number;journalKey:(sequence:number)=>string;journalValue:(sequence:number)=>unknown}){
 if(params.pluginId!=='memory-core'||!Number.isSafeInteger(params.initialSequence)||params.initialSequence<0)throw new MemoryError('validation','Invalid event journal request');
 const cursors=entries(params.cursorOptions.namespace),journal=entries(params.journalOptions.namespace);
 const cursor=cursors.find(entry=>entry.key===params.cursorKey)?.value as {kind?:string;lastSequence?:number}|undefined;
 const previous=cursor?.kind==='cursor'&&Number.isSafeInteger(cursor.lastSequence)?cursor.lastSequence!:0;
 const sequence=Math.max(previous,params.initialSequence)+1;if(!Number.isSafeInteger(sequence))throw new MemoryError('storage','Event sequence overflow');
 const createdAt=Math.max(Date.now(),...journal.map(entry=>entry.createdAt+1));
 save(params.cursorOptions.namespace,{key:params.cursorKey,value:{kind:'cursor',lastSequence:sequence},createdAt});
 save(params.journalOptions.namespace,{key:params.journalKey(sequence),value:params.journalValue(sequence),createdAt});
 // The shared service scopes retention to the agent. Foreign event state is
 // outside this private workspace and cannot be pruned by another agent's run.
 for(const[namespace,all,max]of [[params.journalOptions.namespace,journal,params.journalOptions.maxEntries],[params.cursorOptions.namespace,cursors.filter(entry=>entry.key!==params.cursorKey),params.cursorOptions.maxEntries]] as const){
  const oldest=[...all].sort((a,b)=>a.createdAt-b.createdAt||(a.key<b.key?-1:1));
  for(const entry of oldest.slice(0,Math.max(0,oldest.length+1-max)))unlinkSync(safe(`${directory(namespace)}/${sha256(entry.key)}.md`));
 }
 return sequence;
}
