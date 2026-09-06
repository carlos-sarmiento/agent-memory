import { mkdtemp,rm,cp,writeFile,symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { bindDreamWorkspace,writeMemoryCoreWorkspaceEntries,readMemoryCoreWorkspaceEntries,memoryCoreWorkspaceStateKey,writeMemoryCoreWorkspaceEntry } from '../../src/dreaming/state.js';
import { encodeRecord,sha256 } from '../../src/storage/markdown.js';
it('restores identical keys and exact upstream values after relocation and rejects foreign attribution',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dream-state-'));const a=join(root,'first');const b=join(root,'second');const releases:Array<()=>void>=[];
 try{
  const {mkdir}=await import('node:fs/promises');await mkdir(a);releases.push(bindDreamWorkspace(a,'agent'));
  await Promise.all(Array.from({length:100},(_,index)=>writeMemoryCoreWorkspaceEntry({workspaceDir:a,namespace:`concurrent-${index}`,key:'shared-parent',value:index})));
  const entries=[{key:'memory/2026-09-06.md:1:2',value:{version:1,recallDays:['2026-09-04','2026-09-05','2026-09-06'],queryHashes:['a','b','c'],recallCount:3,snippet:'```quoted```'}},{key:'other',value:{nested:[null,'é',false]}}];
  await writeMemoryCoreWorkspaceEntries({workspaceDir:a,namespace:'short-term-recall',entries});await cp(a,b,{recursive:true});releases.push(bindDreamWorkspace(b,'agent'));
  expect(memoryCoreWorkspaceStateKey(a)).toBe(memoryCoreWorkspaceStateKey(b));
  const loaded=await readMemoryCoreWorkspaceEntries({workspaceDir:b,namespace:'short-term-recall'});expect(loaded.sort((a,b)=>a.key.localeCompare(b.key))).toEqual(entries.sort((a,b)=>a.key.localeCompare(b.key)));
  await writeMemoryCoreWorkspaceEntries({workspaceDir:b,namespace:'short-term-recall',entries:[entries[0]!]});expect(await readMemoryCoreWorkspaceEntries({workspaceDir:a,namespace:'short-term-recall'})).toHaveLength(2);
  await writeFile(join(b,'.state/records/short-term-recall',sha256(entries[0]!.key)+'.md'),encodeRecord('foreign','short-term-recall',entries[0]!.key,{}));
  await expect(readMemoryCoreWorkspaceEntries({workspaceDir:b,namespace:'short-term-recall'})).rejects.toThrow('identity mismatch');
  await expect(writeMemoryCoreWorkspaceEntry({workspaceDir:b,namespace:'../escape',key:'x',value:{}})).rejects.toThrow();
  await symlink('/tmp',join(b,'.state/records/link'));await expect(readMemoryCoreWorkspaceEntries({workspaceDir:b,namespace:'link'})).rejects.toThrow();
 }finally{for(const release of releases)release();await rm(root,{recursive:true,force:true});}
});
