import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { MarkdownStore } from '../../src/storage/store.js';
import { NoteRepository } from '../../src/storage/notes.js';
import { decodeRecord } from '../../src/storage/markdown.js';
it('commits note bytes and their upstream provenance together and quarantines unexplained edits',async()=>{
 const root=await mkdtemp(join(tmpdir(),'note-provenance-'));const store=await MarkdownStore.open(root);const notes=new NoteRepository(store);
 try{
  const created=await notes.write('a',{operation:'create',content:'First trusted claim.'},'create',{sessionKind:'interactive'});
  let note=notes.read('a',created.path);expect(note.metadata.provenance.originClass).toBe('agent');
  await notes.write('a',{operation:'append',path:note.path,expected_revision:note.revision,content:'Second trusted claim.'},'append',{sessionKind:'interactive'});
  note=notes.read('a',note.path);expect(note.metadata.provenance.originClass).toBe('agent');
  const ledger=[...store.snapshot()].filter(([path])=>path.includes('/memory-artifact-provenance/'));expect(ledger).toHaveLength(1);expect(decodeRecord(ledger[0]![1]).value).toMatchObject({originClass:'agent'});
  const fullPath=`agents/a/${note.path}`;
  await store.mutate(snapshot=>({changes:new Map([[fullPath,snapshot.get(fullPath)!.replace('First trusted claim.','Outside-writer claim.')]]),result:undefined}));
  note=notes.read('a',note.path);expect(note.metadata.provenance.originClass).toBe('untrusted');
  await notes.write('a',{operation:'append',path:note.path,expected_revision:note.revision,content:'A later authorized addition.'},'append-after-edit',{sessionKind:'interactive'});
  expect(notes.read('a',note.path).metadata.provenance.originClass).toBe('untrusted');
  const state=[...store.snapshot()].find(([path])=>path.includes('/memory-artifact-provenance/'))!;expect(decodeRecord(state[1]).value).toMatchObject({originClass:'untrusted'});
  const current=notes.read('a',note.path);await notes.delete('a',note.path,current.revision,'delete');
  expect([...store.snapshot()].some(([path])=>path.includes('/memory-artifact-provenance/'))).toBe(false);

 }finally{await store.close();await rm(root,{recursive:true,force:true});}
});
