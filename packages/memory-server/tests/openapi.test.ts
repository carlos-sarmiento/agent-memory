import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { expect,it } from 'vitest';
import { MarkdownStore,NoteRepository,SearchIndex } from '@oripoto/memory-core';
import { createMemoryHttpServer } from '../src/http.js';
it('serves the committed OpenAPI document publicly at the exact well-known path',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memory-openapi-'));const store=await MarkdownStore.open(join(root,'repo'));const notes=new NoteRepository(store);const index=await SearchIndex.open(notes,['a'],join(root,'cache'));
 const server=createMemoryHttpServer({notes,index,agents:{a:{token:randomBytes(32).toString('base64url')}}});server.listen(0,'127.0.0.1');await once(server,'listening');const baseUrl=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 try{
  const committed=JSON.parse(await readFile(new URL('../../../api/openapi.json',import.meta.url),'utf8'));
  const get=await fetch(baseUrl+'/.well-known/openapi.json');
  expect(get.status).toBe(200);expect(get.headers.get('content-type')).toBe('application/json');expect(get.headers.get('cache-control')).toBe('public, max-age=300');
  const served=await get.json() as {openapi:string};
  expect(served).toEqual(committed);expect(served.openapi).toMatch(/^3\./);
  const head=await fetch(baseUrl+'/.well-known/openapi.json',{method:'HEAD'});
  expect(head.status).toBe(200);expect(head.headers.get('content-type')).toBe('application/json');expect(await head.text()).toBe('');
  for(const method of ['POST','PUT','PATCH','DELETE']){const response=await fetch(baseUrl+'/.well-known/openapi.json',{method});expect(response.status).toBe(405);expect(response.headers.get('allow')).toBe('GET, HEAD');}
  // Neighbouring and old ad-hoc paths still need an agent credential.
  for(const path of ['/.well-known/openapi.json/','/.well-known/openapi.jsonx','/.well-known/openapi','/.well-known/','/openapi.json','/v1/openapi.json','/api/openapi.json','/docs'])expect((await fetch(baseUrl+path)).status).toBe(401);
  expect((await fetch(baseUrl+'/v1/identity')).status).toBe(401);
 }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await index.close();await store.close();await rm(root,{recursive:true,force:true});}
});
