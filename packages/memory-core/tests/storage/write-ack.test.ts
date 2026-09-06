import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MarkdownStore } from '../../src/storage/store.js';
import { NoteRepository } from '../../src/storage/notes.js';

it('indexes outside the writer barrier, coalesces retries, and persists the exact ready acknowledgment',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-write-ack-'));let store=await MarkdownStore.open(root);let notes=new NoteRepository(store);
 let release!:()=>void;const waiting=new Promise<void>(resolve=>{release=resolve;});const indexAfterCommit=vi.fn(async()=>{await waiting;return true;});
 const input={operation:'create' as const,content:'Orchard memory'};
 try{
  const write=notes.write('a',input,'request',{indexAfterCommit});
  await vi.waitFor(()=>expect(indexAfterCommit).toHaveBeenCalledOnce());
  expect(notes.list('a').documents).toHaveLength(1);
  const retry=notes.write('a',input,'request',{indexAfterCommit});
  await notes.write('b',{operation:'create',content:'Another writer proceeds'},'other');
  await expect(notes.write('a',{...input,content:'collision'},'request')).rejects.toMatchObject({code:'conflict'});
  release();const response=await write;expect(response.indexing).toBe('ready');expect(await retry).toEqual(response);expect(indexAfterCommit).toHaveBeenCalledOnce();
  await store.close();store=await MarkdownStore.open(root);notes=new NoteRepository(store);
  expect(await notes.write('a',input,'request',{indexAfterCommit})).toEqual(response);expect(indexAfterCommit).toHaveBeenCalledOnce();
 }finally{release();await store.close();await rm(root,{recursive:true,force:true});}
});
it('returns durable pending success when indexing fails and never retries the committed mutation',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-write-pending-'));const store=await MarkdownStore.open(root);const notes=new NoteRepository(store);
 const input={operation:'create' as const,content:'Durable even with broken index'};
 try{
  const first=await notes.write('a',input,'request',{indexAfterCommit:async()=>{throw Error('index failed');}});
  expect(first.indexing).toBe('pending');expect(notes.read('a',first.path).body).toContain(input.content);
  expect(await notes.write('a',input,'request',{indexAfterCommit:async()=>true})).toEqual(first);
 }finally{await store.close();await rm(root,{recursive:true,force:true});}
});
it('acknowledges a durable prepared reply and replays it after an interrupted receipt installation',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-write-reply-recovery-'));let prepared=0;
 let store=await MarkdownStore.open(root,{onBoundary:boundary=>{if(boundary==='prepared'&&++prepared===2)throw Error('receipt installation interrupted');}});let notes=new NoteRepository(store);
 const input={operation:'create' as const,content:'Prepared receipt survives'};
 try{
  const result=await notes.write('a',input,'request',{indexAfterCommit:async()=>true});expect(result.indexing).toBe('ready');
  await store.close();store=await MarkdownStore.open(root);notes=new NoteRepository(store);
  expect(await notes.write('a',input,'request')).toEqual(result);expect(notes.list('a').documents).toHaveLength(1);
 }finally{await store.close();await rm(root,{recursive:true,force:true});}
});
