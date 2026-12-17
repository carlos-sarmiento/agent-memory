import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { expect,it } from 'vitest';
import { MarkdownStore,NoteRepository,SearchIndex } from '@oripoto/memory-core';
import { MemoryClient } from '@oripoto/memory-client';
import { SessionRepository } from '../src/sessions.js';
import { createMemoryHttpServer } from '../src/http.js';
it('uses real HTTP authentication and shared client for default-self, explicit foreign reads, context and revision writes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-http-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);const index=await SearchIndex.open(notes,['a','b'],join(root,'cache'));
 const agents={a:{token:randomBytes(32).toString('base64url')},b:{token:randomBytes(32).toString('base64url')}};
 const server=createMemoryHttpServer({notes,index,agents,sessions:new SessionRepository(store)});server.listen(0,'127.0.0.1');await once(server,'listening');const baseUrl=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const a=new MemoryClient({baseUrl,token:agents.a.token});const b=new MemoryClient({baseUrl,token:agents.b.token});
 try{
  expect(await a.identity()).toEqual({agent_id:'a',api_version:1});
  const own=await a.write({operation:'create',path:'MEMORY.md',content:'- My orchard.'},{requestId:'original-write'});
  expect(own.indexing).toBe('ready');
  expect(await a.write({operation:'create',path:'MEMORY.md',content:'- My orchard.'},{requestId:'original-write'})).toEqual(own);
  const foreign=await b.write({operation:'create',path:'MEMORY.md',content:'- Foreign orchard.',tags:['foreign']});
  expect((await a.search({query:'orchard'})).matches.map(match=>match.agent_id)).toEqual(['a']);
  expect((await a.search({query:'orchard',agents:'all'})).matches).toHaveLength(2);
  expect((await a.get({agent:'b',path:'MEMORY.md'})).revision).toBe(foreign.revision);
  expect((await a.context()).text).toContain('My orchard');expect((await a.context()).text).not.toContain('Foreign orchard');
  await a.write({operation:'append',path:'MEMORY.md',content:'- Apple.',expected_revision:own.revision});
  await expect(a.write({operation:'append',path:'MEMORY.md',content:'- Stale.',expected_revision:own.revision})).rejects.toMatchObject({status:409});
  const invalid=await fetch(baseUrl+'/v1/write',{method:'POST',headers:{authorization:`Bearer ${agents.a.token}`,'content-type':'application/json','idempotency-key':'spoof'},body:JSON.stringify({operation:'create',agent:'b',content:'Spoof'})});expect(invalid.status).toBe(403);
  expect((await fetch(baseUrl+'/v1/dream',{method:'POST',headers:{authorization:`Bearer ${agents.a.token}`,'content-type':'application/json','idempotency-key':'no-dream-configured'},body:'{}'})).status).toBe(503);
  expect((await fetch(baseUrl+'/v1/identity')).status).toBe(401);
  const leading='---\ntitle: Example\n---\nA verbatim HTTP fact.';
  const journal=await a.write({operation:'create',content:leading,tags:['http-journal']},{requestId:'delimiter-create'});
  expect(notes.read('a',journal.path).body.trim()).toBe(leading);
  expect((await a.context()).text).toContain('A verbatim HTTP fact.');
  const replacement='---\nAn unclosed horizontal-rule fact.';
  const revised=await a.write({operation:'replace',path:journal.path,content:replacement,expected_revision:journal.revision},{requestId:'delimiter-replace'});
  expect(notes.read('a',revised.path).entryArtifact).toBe(true);
  expect(notes.read('a',revised.path).body.trim()).toBe(replacement);
  expect(await a.write({operation:'replace',path:journal.path,content:replacement,expected_revision:journal.revision},{requestId:'delimiter-replace'})).toEqual(revised);
 }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await index.close();await store.close();await rm(root,{recursive:true,force:true});}
});

it('does not accept bearer identity as an owner grant, including owner self', async () => {
 const root=await mkdtemp(join(tmpdir(),'memory-owner-bearer-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);const index=await SearchIndex.open(notes,['a','owner'],join(root,'cache'));
 const tokens={a:randomBytes(32).toString('base64url'),owner:randomBytes(32).toString('base64url')};
 const agents={a:{token:tokens.a},owner:{token:tokens.owner}};
 const server=createMemoryHttpServer({notes,index,agents,sessions:new SessionRepository(store)});server.listen(0,'127.0.0.1');await once(server,'listening');
 const baseUrl=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const a=new MemoryClient({baseUrl,token:tokens.a});const c=new MemoryClient({baseUrl,token:tokens.owner});
 try{
  await expect(a.contextFor('owner')).rejects.toMatchObject({status:403});
  await expect(a.get({agent:'owner',path:'MEMORY.md'})).rejects.toMatchObject({status:403});
  await expect(a.search({query:'private',agents:['owner']})).rejects.toMatchObject({status:403});
  expect((await a.search({query:'private',agents:'all'})).matches).toHaveLength(0);
  await expect(a.write({operation:'create',agent:'owner',content:'No grant'})).rejects.toMatchObject({status:403});
  await expect(a.delete({agent:'owner',path:'MEMORY.md',expected_revision:'a'.repeat(64)})).rejects.toMatchObject({status:403});
  await expect(a.dream({agent:'owner'})).rejects.toMatchObject({status:403});
  await expect(c.context()).rejects.toMatchObject({status:403});
  await expect(c.write({operation:'create',content:'No owner bypass'})).rejects.toMatchObject({status:403});
 }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await index.close();await store.close();await rm(root,{recursive:true,force:true});}
});
