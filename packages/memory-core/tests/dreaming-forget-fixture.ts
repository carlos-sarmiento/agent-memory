// Competing forget writer for upstream phase/diary tests. Uses the original
// scrub algorithm and actual Markdown state + workspace lock. The OpenClaw
// database/index deletion API is outside the service's note-delete contract.
import { readFile,writeFile,readdir,rm } from 'node:fs/promises';
import { join,basename } from 'node:path';
import { readStore,writeStore } from '../src/upstream/short-term-promotion-store.js';
import { listMemoryEntryOrigins,recordMemorySessionTombstones,deleteMemoryEntryOrigins } from '../src/dreaming/origins.js';
import { withMemoryWorkspaceLock } from '../src/upstream/memory-workspace-lock.js';
import { readSessionIngestionState,writeSessionIngestionState } from '../src/upstream/session-ingestion.js';
import { referencesSession,scrubMemoryContent } from './upstream-forget-scrub.js';
async function files(root:string):Promise<string[]>{
 const entries=await readdir(root,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
 const result:string[]=[];for(const entry of entries){if(entry.name==='.state')continue;const path=join(root,entry.name);if(entry.isDirectory())result.push(...await files(path));else if(entry.isFile()&&entry.name.endsWith('.md'))result.push(path);}return result;
}
export async function forgetMemoryEntries(params:{cfg:any;agentId:string;sessionIds:string[]}){
 const workspace=params.cfg.agents.entries?.[params.agentId]?.workspace??params.cfg.agents.list?.find((agent:any)=>agent.id===params.agentId)?.workspace;
 return withMemoryWorkspaceLock(workspace,async()=>{
  const sessionIds=new Set(params.sessionIds);
  const origins=listMemoryEntryOrigins({agentId:params.agentId,sessionIds:params.sessionIds});
  const entryKeys=new Set(origins.map(origin=>origin.entryKey));
  const store=await readStore(workspace,new Date().toISOString());const removed=Object.values(store.entries).filter(entry=>entryKeys.has(entry.key)||referencesSession(`${entry.path}\n${entry.snippet}`,params.agentId,sessionIds));
  const corpusSnippets=new Set<string>();
  const corpusRoot=join(workspace,'memory','.dreams','session-corpus');
  for(const path of await files(corpusRoot)){
   const content=await readFile(path,'utf8');const lines=content.split('\n');const retained=lines.filter(line=>{
    if(!referencesSession(line,params.agentId,sessionIds))return true;
    const snippet=/^\[[^\]]+#L\d+\]\s*(.+)$/u.exec(line.trimEnd())?.[1]?.trim();if(snippet&&snippet.length>=12)corpusSnippets.add(snippet);return false;
   });
   if(retained.length!==lines.length){const content=retained.join('\n');if(content.trim())await writeFile(path,content);else await rm(path);}
  }
  for(const path of await files(workspace)){
   if(path.startsWith(corpusRoot+'/'))continue;
   const content=await readFile(path,'utf8');const scrubbed=scrubMemoryContent({content,entryKeys,sessionIds,corpusSnippets:['DREAMS.md','dreams.md'].includes(basename(path))?new Set([...corpusSnippets,...removed.map(entry=>entry.snippet)]):corpusSnippets,agentId:params.agentId});if(content!==scrubbed.content)await writeFile(path,scrubbed.content);
  }
  for(const entry of removed)delete store.entries[entry.key];await writeStore(workspace,store);
  const state=await readSessionIngestionState(workspace);
  state.files=Object.fromEntries(Object.entries(state.files).filter(([key])=>!referencesSession(key,params.agentId,sessionIds)));
  state.seenMessages=Object.fromEntries(Object.entries(state.seenMessages).filter(([key])=>!referencesSession(key,params.agentId,sessionIds)));
  await writeSessionIngestionState(workspace,state);
  recordMemorySessionTombstones({agentId:params.agentId,sessionIds:params.sessionIds});
  deleteMemoryEntryOrigins({agentId:params.agentId,entryKeys:removed.map(entry=>entry.key),sessionIds:params.sessionIds});
  return {artifacts:{shortTermEntries:removed.length}};
 });
}
