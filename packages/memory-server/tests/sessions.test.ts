import { mkdtemp,rm,cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { MarkdownStore } from '@oripoto/memory-core';
import { SessionRepository } from '../src/sessions.js';
it('keeps successful flush checkpoints monotonic, self-scoped and restorable from Markdown',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-flush-cursor-'));let store=await MarkdownStore.open(join(root,'repo'));let repo=new SessionRepository(store);
 try{
  expect(repo.flushCheckpoint('a','channel / one')).toMatchObject({session_id:'channel / one',flushed_seq:-1,daily_path:expect.stringMatching(/^memory\/\d{4}-\d{2}-\d{2}\.md$/)});
  await Promise.all([20,3,17,30,12].map(through_seq=>repo.saveFlushCheckpoint('a',{session_id:'channel / one',through_seq})));
  expect(repo.flushCheckpoint('a','channel / one').flushed_seq).toBe(30);
  expect(repo.flushCheckpoint('b','channel / one').flushed_seq).toBe(-1);
  await store.close();await cp(join(root,'repo'),join(root,'restored'),{recursive:true});store=await MarkdownStore.open(join(root,'restored'));repo=new SessionRepository(store);
  expect(repo.flushCheckpoint('a','channel / one').flushed_seq).toBe(30);
  expect((await repo.saveFlushCheckpoint('a',{session_id:'channel / one',through_seq:30})).flushed_seq).toBe(30);
 }finally{await store.close();await rm(root,{recursive:true,force:true});}
});
