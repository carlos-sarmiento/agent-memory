import { mkdtemp,rm,cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { MarkdownStore,sha256 } from '@oripoto/memory-core';
import { SessionRepository } from '../src/sessions.js';
import { sessionEventsRequest } from '@oripoto/memory-client';
const event=(seq:number,text:string,part_index=0,part_count=1)=>({seq,time:'2026-09-06T01:00:00.000Z',role:'user' as const,text,source_digest:sha256(`source-${seq}`),source_message_id:`message-${seq}`,author_id:'human',origin_class:'owner' as const,session_kind:'interactive' as const,part_index,part_count});
it('durably assembles segmented originals, retains explicit skips and acknowledges only a contiguous source prefix',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-session-'));let store=await MarkdownStore.open(join(root,'repo'));let repo=new SessionRepository(store);
 try{
  const session_id='channel / one';
  const tail={session_id,through_seq:2,events:[event(2,'Tail'),event(0,'世界',1,2)]};
  expect((await repo.accept('a',tail)).acknowledged_seq).toBe(-1);
  const middle={session_id,through_seq:2,events:[{seq:1,source_digest:sha256('non-message'),skipped_reason:'non_message' as const}]};
  expect((await repo.accept('a',middle)).acknowledged_seq).toBe(-1);
  await store.close();await cp(join(root,'repo'),join(root,'clone'),{recursive:true});store=await MarkdownStore.open(join(root,'clone'));repo=new SessionRepository(store);
  expect(repo.cursor('a',session_id).acknowledged_seq).toBe(-1);
  expect((await repo.accept('a',{session_id,through_seq:2,events:[event(0,'Hello ',0,2)]})).acknowledged_seq).toBe(2);
  expect(repo.events('a',session_id)).toEqual([{...event(0,'Hello 世界'),part_index:undefined,part_count:undefined},middle.events[0],{...event(2,'Tail'),part_index:undefined,part_count:undefined}].map(value=>Object.fromEntries(Object.entries(value!).filter(([,value])=>value!==undefined))));
  expect((await repo.accept('a',tail)).acknowledged_seq).toBe(2);expect(repo.cursor('b',session_id).acknowledged_seq).toBe(-1);
  await expect(repo.accept('a',{session_id,through_seq:2,events:[event(0,'Changed',0,2)]})).rejects.toMatchObject({code:'conflict'});
  await expect(repo.accept('a',{session_id,through_seq:2,events:[{...event(2,'Tail'),source_digest:sha256('changed')}]})).rejects.toMatchObject({code:'conflict'});
  expect(repo.events('a',session_id)).toHaveLength(3);
 }finally{await store.close();await rm(root,{recursive:true,force:true});}
});
it('bounds source segments, batch bytes, source sequence and field surface',()=>{
 for(const invalid of [
  {session_id:'s',through_seq:1,events:[event(1,'a'.repeat(65537))]},
  {session_id:'s',through_seq:1,events:[event(1,'a',1,1)]},
  {session_id:'s',through_seq:1,events:[event(2,'a')]},
  {session_id:'s',through_seq:4,events:[1,2,3,4].map(seq=>event(seq,'a'.repeat(65536)))},
  {session_id:'s',through_seq:1,events:[{...event(1,'a'),tool_arguments:'excluded'}]},
 ])expect(sessionEventsRequest.safeParse(invalid).success).toBe(false);
});
it('serializes out-of-order concurrent batches without losing admitted source events',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-session-race-'));const store=await MarkdownStore.open(root);const repo=new SessionRepository(store);
 try{
  await Promise.all(Array.from({length:100},(_,index)=>repo.accept('a',{session_id:'s',through_seq:99,events:[event(99-index,`Message ${99-index}`)]})));
  expect(repo.cursor('a','s').acknowledged_seq).toBe(99);expect(repo.events('a','s')).toHaveLength(100);
 }finally{await store.close();await rm(root,{recursive:true,force:true});}
});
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
