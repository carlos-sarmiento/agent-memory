// A competing writer fixture for the original diary locking test. The separate
// OpenClaw forget API is outside this service's note-delete contract. Simulate
// its locked diary rewrite; preserve every diary test assertion unchanged.
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readStore,writeStore } from '../src/upstream/short-term-promotion-store.js';
import { listMemoryEntryOrigins,recordMemorySessionTombstones,deleteMemoryEntryOrigins } from '../src/dreaming/origins.js';
import { withMemoryWorkspaceLock } from '../src/upstream/memory-workspace-lock.js';
export async function forgetMemoryEntries(params:{cfg:{agents:{entries:Record<string,{workspace:string}>}};agentId:string;sessionIds:string[]}){
 const workspace=params.cfg.agents.entries[params.agentId]!.workspace;
 return await withMemoryWorkspaceLock(workspace,async()=>{
  const origins=listMemoryEntryOrigins({agentId:params.agentId,sessionIds:params.sessionIds});
  const store=await readStore(workspace,new Date().toISOString());const removed=origins.map(origin=>store.entries[origin.entryKey]).filter(entry=>entry!==undefined);
  for(const entry of removed)delete store.entries[entry.key];
  await writeStore(workspace,store);recordMemorySessionTombstones({agentId:params.agentId,sessionIds:params.sessionIds});
  deleteMemoryEntryOrigins({agentId:params.agentId,entryKeys:removed.map(entry=>entry.key),sessionIds:params.sessionIds});
  const path=join(workspace,'DREAMS.md');let content=await readFile(path,'utf8');for(const entry of removed)content=content.replaceAll(entry.snippet,'');
  const sections=content.split(/(?=^## )/m);
  await writeFile(path,sections.filter(section=>!params.sessionIds.some(id=>section.startsWith(`## Session ID: ${id}\n`))).join(''));
  return {artifacts:{shortTermEntries:removed.length}};
 });
}
