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
it('rejects invalid vectors, count/index errors and changing dimensions',async()=>{
 for(const data of [[],[{index:0,embedding:[0,0]}],[{index:1,embedding:[1,1]}],[{index:0,embedding:[null,1]}]]){
  const provider=new HttpEmbeddings({baseUrl:'http://provider/v1/',token:'explicit',model:'embed',fetch:async()=>new Response(JSON.stringify({data}))});
  await expect(provider.embed(['text'])).rejects.toThrow();
 }
 let dimensions=2;
 const provider=new HttpEmbeddings({baseUrl:'http://provider/v1',token:'explicit',model:'embed',fetch:async()=>new Response(JSON.stringify({data:[{index:0,embedding:Array(dimensions).fill(1)}]}))});
 await provider.embed(['first']);dimensions=3;await expect(provider.embed(['second'])).rejects.toThrow('dimensions changed');
});
it('retries transient HTTP failures and propagates cancellation during backoff',async()=>{
 const abort=new AbortController();let calls=0;
 const provider=new HttpEmbeddings({baseUrl:'http://provider/v1',token:'explicit',model:'embed',fetch:async()=>{calls++;abort.abort(new Error('cancelled'));return new Response('',{status:503});}});
 await expect(provider.embed(['text'],abort.signal)).rejects.toThrow('cancelled');expect(calls).toBe(1);
});
