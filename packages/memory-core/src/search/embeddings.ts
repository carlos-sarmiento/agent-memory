import { setTimeout as delay } from 'node:timers/promises';
import { sha256 } from '../storage/markdown.js';
import type { Embeddings } from './index.js';
/** Explicit OpenAI-compatible embedding endpoint. No ambient credentials. */
export class HttpEmbeddings implements Embeddings {
  readonly identity: string;
  private dimensions?: number;
  private cache = new Map<string,number[]>();
  private endpoint: URL;
  constructor(private options: { baseUrl: string; token: string; model: string; fetch?: typeof fetch }) {
    const base=new URL(options.baseUrl.endsWith('/')?options.baseUrl:options.baseUrl+'/');
    if (!['http:','https:'].includes(base.protocol)||base.username||base.password||base.search||base.hash) throw new Error('Invalid embedding base URL');
    if(!options.model||!options.token||/[\r\n]/.test(options.token))throw new Error('Explicit embedding model and token required');
    this.endpoint=new URL('embeddings',base);this.identity=sha256(JSON.stringify([base.href,options.model]));
  }
  async embed(texts:string[],signal?:AbortSignal):Promise<number[][]>{
    const result:number[][]=[];const missing:Array<{text:string;key:string;index:number}>=[];
    for(const [index,text] of texts.entries()){
      const key=sha256(JSON.stringify([this.identity,this.dimensions??null,text]));const cached=this.cache.get(key);
      if(cached)result[index]=[...cached];else missing.push({text,key,index});
    }
    for(let offset=0;offset<missing.length;){
      const batch:typeof missing=[];
      while(offset<missing.length&&batch.length<32){
        const next=missing[offset]!;
        if(Buffer.byteLength(JSON.stringify({model:this.options.model,input:[...batch.map(value=>value.text),next.text]}))>131072){if(!batch.length)throw new Error('Embedding input exceeds 128 KiB');break;}
        batch.push(next);offset++;
      }
      const vectors=await this.request(batch.map(value=>value.text),signal);
      for(const [index,entry]of batch.entries()){
        const vector=vectors[index]!;result[entry.index]=vector;
        this.cache.set(sha256(JSON.stringify([this.identity,this.dimensions,entry.text])),[...vector]);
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
        if(vectors.some(vector=>vector.length!==dimensions)||(this.dimensions!==undefined&&this.dimensions!==dimensions))throw new Error('Embedding dimensions changed; restart with a new index generation');
        this.dimensions=dimensions;return vectors;
      }catch(error){parent?.throwIfAborted();if(!retry&&!(error instanceof TypeError))throw error;if(attempt===2)throw error;}
      await delay(attempt===0?1000:4000,undefined,{signal:parent});
    }
    throw new Error('Unreachable embedding retry state');
  }
}
