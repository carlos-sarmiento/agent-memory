import { expect,it,vi } from 'vitest';
import { HttpEmbeddings } from '../../src/search/embeddings.js';
it('bounds batches, reorders indexed responses and caches the exact input in one embedding space',async()=>{
 const sizes:number[]=[];
 const transport=vi.fn(async(_url:unknown,request:RequestInit|undefined)=>{
  const body=JSON.parse(request!.body as string);sizes.push(body.input.length);expect(Buffer.byteLength(request!.body as string)).toBeLessThanOrEqual(131072);
  return new Response(JSON.stringify({data:body.input.map((_:string,index:number)=>({index,embedding:[index+1,1]})).reverse()}));
 });
 const provider=new HttpEmbeddings({baseUrl:'http://provider/v1',token:'explicit',model:'embed',fetch:transport});
 const input=Array.from({length:70},(_,index)=>`document ${index}`);const vectors=await provider.embed(input);
 expect(sizes).toEqual([32,32,6]);expect(vectors[0]).toEqual([1,1]);expect(vectors[31]).toEqual([32,1]);
 expect(await provider.embed(input)).toEqual(vectors);expect(transport).toHaveBeenCalledTimes(3);
});
it('rejects invalid vectors and starts a coherent new space when dimensions change',async()=>{
 for(const data of [[],[{index:0,embedding:[0,0]}],[{index:1,embedding:[1,1]}],[{index:0,embedding:[null,1]}]]){
  const provider=new HttpEmbeddings({baseUrl:'http://provider/v1/',token:'explicit',model:'embed',fetch:async()=>new Response(JSON.stringify({data}))});
  await expect(provider.embed(['text'])).rejects.toThrow();
 }
 let dimensions=2;
 const provider=new HttpEmbeddings({baseUrl:'http://provider/v1',token:'explicit',model:'embed',fetch:async(_url,request)=>new Response(JSON.stringify({data:JSON.parse(String(request?.body)).input.map((_text:string,index:number)=>({index,embedding:Array(dimensions).fill(1)}))}))});
 await provider.embed(['first']);const oldSpace=provider.identity;dimensions=3;expect(await provider.embed(['first','second'])).toEqual([[1,1,1],[1,1,1]]);expect(provider.identity).not.toBe(oldSpace);
});
it('retries transient HTTP failures and propagates cancellation during backoff',async()=>{
 const abort=new AbortController();let calls=0;
 const provider=new HttpEmbeddings({baseUrl:'http://provider/v1',token:'explicit',model:'embed',fetch:async()=>{calls++;abort.abort(new Error('cancelled'));return new Response('',{status:503});}});
 await expect(provider.embed(['text'],abort.signal)).rejects.toThrow('cancelled');expect(calls).toBe(1);
});
it('restores exact-space vectors from a disposable cache and replaces corrupt cache data from the provider',async()=>{
 const {mkdtemp,rm,readdir,writeFile}=await import('node:fs/promises');const {join}=await import('node:path');const {tmpdir}=await import('node:os');
 const cacheRoot=await mkdtemp(join(tmpdir(),'memory-embedding-cache-'));let calls=0;
 const options={baseUrl:'http://provider/v1',token:'explicit',model:'embed',cacheRoot,fetch:async(_url:unknown,request:RequestInit|undefined)=>{calls++;return Response.json({data:JSON.parse(String(request?.body)).input.map((_text:string,index:number)=>({index,embedding:[2,3]}))});}};
 try{
  const first=new HttpEmbeddings(options);expect(await first.embed(['exact input'])).toEqual([[2,3]]);const identity=first.identity;
  const restored=new HttpEmbeddings(options);expect(await restored.embed(['exact input'])).toEqual([[2,3]]);expect(restored.identity).toBe(identity);expect(calls).toBe(1);
  const directory=join(cacheRoot,(await readdir(cacheRoot))[0]!);const vector=(await readdir(directory)).find(file=>file!=='space.json')!;await writeFile(join(directory,vector),'[0,0]');
  expect(await new HttpEmbeddings(options).embed(['exact input'])).toEqual([[2,3]]);expect(calls).toBe(2);
  expect(await new HttpEmbeddings({...options,model:'another-model'}).embed(['exact input'])).toEqual([[2,3]]);expect(calls).toBe(3);
 }finally{await rm(cacheRoot,{recursive:true,force:true});}
});
it('does not serialize query embeddings behind a blocked corpus batch', async () => {
 let release!:()=>void, started!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;});const entered=new Promise<void>(resolve=>{started=resolve;});
 const provider=new HttpEmbeddings({baseUrl:'http://provider/v1',token:'explicit',model:'embed',fetch:async(_url,request)=>{
  const input=JSON.parse(String(request?.body)).input as string[];
  if(input.length>1){started();await held;}
  return Response.json({data:input.map((_,index)=>({index,embedding:[1,2]}))});
 }});
 const indexing=provider.embed(['document one','document two']);
 try{await entered;expect(await provider.embed(['query'])).toEqual([[1,2]]);}finally{release();await indexing;}
});
