import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '../storage/atomic.js';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256 } from '../storage/markdown.js';
import type { Embeddings } from './index.js';
/** Explicit OpenAI-compatible embedding endpoint. No ambient credentials. */
export class HttpEmbeddings implements Embeddings {
  private providerIdentity: string;
  get identity(): string { return sha256(JSON.stringify([this.providerIdentity,this.dimensions??null])); }
  private initialization?: Promise<void>;
  private active = 0;
  private cacheDirectory?:string;
  private dimensions?: number;
  private cache = new Map<string,number[]>();
  private endpoint: URL;
  constructor(private options: { baseUrl: string; token: string; model: string; fetch?: typeof fetch; cacheRoot?:string }) {
    const base=new URL(options.baseUrl.endsWith('/')?options.baseUrl:options.baseUrl+'/');
    if (!['http:','https:'].includes(base.protocol)||base.username||base.password||base.search||base.hash) throw new Error('Invalid embedding base URL');
    if(!options.model||!options.token||/[\r\n]/.test(options.token))throw new Error('Explicit embedding model and token required');
    this.endpoint=new URL('embeddings',base);this.providerIdentity=sha256(JSON.stringify([base.href,options.model]));
    if(options.cacheRoot)this.cacheDirectory=join(options.cacheRoot,this.providerIdentity);
  }
  async embed(texts:string[],signal?:AbortSignal):Promise<number[][]>{
    signal?.throwIfAborted();
    if (this.active >= 32) throw new Error('Embedding capacity exhausted');
    this.active++;
    try {
      this.initialization ??= (async () => {
        if(this.cacheDirectory){
          try{await mkdir(this.cacheDirectory,{recursive:true});}catch{delete this.cacheDirectory;}
          if(this.cacheDirectory)try{const value=JSON.parse(await readFile(join(this.cacheDirectory,'space.json'),'utf8'));if(Number.isInteger(value.dimensions)&&value.dimensions>0&&value.dimensions<=65536)this.dimensions=value.dimensions;}catch{}
        }
      })();
      await this.initialization;
      for(let attempt=0;attempt<3;attempt++){
        const result=await this.embedCoherent(texts,signal);
        if(result && result.every(vector => vector.length === this.dimensions))return result;
      }
      throw new Error('Embedding dimensions changed repeatedly during one request');
    } finally { this.active--; }
  }
  private async cached(key:string):Promise<number[]|undefined>{
    const memory=this.cache.get(key);if(memory)return[...memory];
    if(!this.cacheDirectory||this.dimensions===undefined)return;
    try{
      const path=join(this.cacheDirectory,`${key}.json`);if((await stat(path)).size>4*1024*1024)return;
      const vector:unknown=JSON.parse(await readFile(path,'utf8'));
      if(Array.isArray(vector)&&vector.length===this.dimensions&&vector.every(value=>typeof value==='number'&&Number.isFinite(value))&&vector.some(value=>value!==0)){this.rememberInMemory(key,vector);return[...vector];}
    }catch{}
  }
  private rememberInMemory(key:string,vector:number[]){
    if(this.cache.size>=512)this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key,[...vector]);
  }
  private async remember(text:string,vector:number[]){
    const dimensions=vector.length;
    const identity=sha256(JSON.stringify([this.providerIdentity,dimensions]));
    const key=sha256(JSON.stringify([identity,dimensions,text]));this.rememberInMemory(key,vector);
    if(this.cacheDirectory)try{await atomicWrite(join(this.cacheDirectory,`${key}.json`),JSON.stringify(vector));await atomicWrite(join(this.cacheDirectory,'space.json'),JSON.stringify({dimensions}));}catch{/* Disposable cache failure does not discard valid provider output. */}
  }
  private async embedCoherent(texts:string[],signal?:AbortSignal):Promise<number[][]|undefined>{
    const result:number[][]=[];const missing:Array<{text:string;key:string;index:number}>=[];
    for(const [index,text] of texts.entries()){
      const key=sha256(JSON.stringify([this.identity,this.dimensions??null,text]));const cached=await this.cached(key);
      if(cached)result[index]=[...cached];else missing.push({text,key,index});
    }
    for(let offset=0;offset<missing.length;){
      const batch:typeof missing=[];
      while(offset<missing.length&&batch.length<32){
        const next=missing[offset]!;
        if(Buffer.byteLength(JSON.stringify({model:this.options.model,input:[...batch.map(value=>value.text),next.text]}))>131072){if(!batch.length)throw new Error('Embedding input exceeds 128 KiB');break;}
        batch.push(next);offset++;
      }
      const previousDimensions=this.dimensions;
      const vectors=await this.request(batch.map(value=>value.text),signal);
      if(previousDimensions!==undefined&&previousDimensions!==this.dimensions){
        this.cache.clear();
        for(const[index,entry]of batch.entries())await this.remember(entry.text,vectors[index]!);
        return;
      }
      for(const [index,entry]of batch.entries()){
        const vector=vectors[index]!;result[entry.index]=vector;
        await this.remember(entry.text,vector);
      }
    }
    return result;
  }
  private async request(input:string[],parent?:AbortSignal):Promise<number[][]>{
    const body=JSON.stringify({model:this.options.model,input});
    for(let attempt=0;attempt<3;attempt++){
      const timeout=AbortSignal.timeout(30000);const signal=parent?AbortSignal.any([parent,timeout]):timeout;
      let retry=false;
      try{
        const response=await(this.options.fetch??fetch)(this.endpoint,{method:'POST',signal,headers:{authorization:`Bearer ${this.options.token}`,'content-type':'application/json'},body});
        if(!response.ok){await response.body?.cancel();retry=response.status===429||response.status>=500;throw new Error(`Embedding endpoint returned HTTP ${response.status}`);}
        const reader=response.body?.getReader();if(!reader)throw new Error('Empty embedding response');const chunks:Uint8Array[]=[];let size=0;
        for(;;){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.length;if(size>16*1024*1024){await reader.cancel();throw new Error('Embedding response exceeds 16 MiB');}chunks.push(chunk.value);}
        const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        if(!Array.isArray(data.data)||data.data.length!==input.length)throw new Error('Embedding count mismatch');
        const rows=data.data as Array<{index:number;embedding:number[]}>;const vectors:number[][]=[];
        for(const row of rows){if(!Number.isInteger(row.index)||row.index<0||row.index>=input.length||vectors[row.index]||!Array.isArray(row.embedding)||!row.embedding.length||row.embedding.length>65536||!row.embedding.every(value=>typeof value==='number'&&Number.isFinite(value))||!row.embedding.some(value=>value!==0))throw new Error('Invalid embedding response');vectors[row.index]=row.embedding;}
        const dimensions=vectors[0]!.length;
        if(vectors.some(vector=>vector.length!==dimensions))throw new Error('Inconsistent embedding dimensions within one response');
        this.dimensions=dimensions;return vectors;
      }catch(error){parent?.throwIfAborted();if(!retry&&!(error instanceof TypeError))throw error;if(attempt===2)throw error;}
      await delay(attempt===0?1000:4000,undefined,{signal:parent});
    }
    throw new Error('Unreachable embedding retry state');
  }
}
