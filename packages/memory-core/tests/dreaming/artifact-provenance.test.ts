import { mkdir, cp, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { withStateDirEnv } from '../artifact-harness.js';
import { bindDreamWorkspace } from '../../src/dreaming/state.js';
import { clearMemoryArtifactProvenance as clear, readMemoryArtifactProvenance as read, recordMemoryArtifactWriteProvenance as record, listMemoryArtifactProvenance as list } from '../../src/upstream/host/memory-artifact-provenance.js';

it('retains quarantine across mismatched source hashes, rollback races and Markdown relocation',async()=>{
 await withStateDirEnv('artifact-relocation-',async({tempRoot})=>{
  const workspace=join(tempRoot,'scratch');await mkdir(workspace);const release=bindDreamWorkspace(workspace,'a');
  const address={workspaceDir:workspace,relativePath:'memory/2026-09-06.md'};
  try{
   await record({...address,contentBefore:'',contentAfter:'first',originClass:'agent',observedAt:1});
   const rollback=await record({...address,contentBefore:'first',contentAfter:'second',originClass:'agent',observedAt:2});
   await record({...address,contentBefore:'external edit',contentAfter:'third',originClass:'agent',observedAt:3});
   await rollback?.();
   expect(await read(address)).toMatchObject({originClass:'untrusted',observedAt:3});
   await clear({...address,contentBefore:'second'});expect(await read(address)).toBeDefined();
   const before=await list({workspaceDir:workspace});
   const clone=join(tempRoot,'relocated');await cp(workspace,clone,{recursive:true});const unbind=bindDreamWorkspace(clone,'a');
   try{expect(await list({workspaceDir:clone})).toEqual(before);}finally{unbind();}
   const wrongOwner=bindDreamWorkspace(clone,'b');
   try{await expect(list({workspaceDir:clone})).rejects.toThrow('identity mismatch');}finally{wrongOwner();}
  }finally{release();}
 });
});

it('serializes 100 conditional reservations and rejects unbound aliases',async()=>{
 await withStateDirEnv('artifact-concurrency-',async({tempRoot})=>{
  const workspace=join(tempRoot,'scratch');await mkdir(workspace);const release=bindDreamWorkspace(workspace,'a');
  try{
   const address={workspaceDir:workspace,relativePath:'MEMORY.md'};
   const rollbacks=await Promise.all(Array.from({length:100},(_,i)=>record({...address,contentBefore:'',contentAfter:`value ${i}`,originClass:i===0?'untrusted':'agent',observedAt:i})));
   const latest=await read(address);expect(latest).toMatchObject({originClass:'untrusted',observedAt:99});
   await Promise.all(rollbacks.slice(0,-1).map(rollback=>rollback?.()));
   expect(await read(address)).toEqual(latest);
   const alias=join(tempRoot,'alias');await symlink(workspace,alias);
   await expect(read({...address,workspaceDir:alias})).rejects.toThrow('Unbound dream workspace');
  }finally{release();}
 });
},30000);
