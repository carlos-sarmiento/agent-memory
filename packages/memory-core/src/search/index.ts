import { Worker } from 'node:worker_threads';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryError } from '../errors.js';
import type { Snapshot } from '../storage/store.js';
import { Mutex } from '../storage/mutex.js';
import { NoteRepository } from '../storage/notes.js';
import { sha256, normalizeTags, compareCodePoints } from '../storage/markdown.js';
import { projectDocuments, type IndexedChunk } from './projection.js';
export interface Embeddings {
  readonly identity: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}
export interface SearchMatch { agent_id: string; path: string; id: string; revision: string; start_line: number; end_line: number; score: number; snippet: string; tags: string[] }
interface WorkerMatch extends SearchMatch { chunkId: string }
export interface SearchInput { query: string; agents?: 'self' | 'all' | string[]; tags?: string[]; limit?: number; min_score?: number }
export interface RecallRequest {caller:string;input:SearchInput;requestId:string;snapshot:Snapshot;matches:Array<{match:SearchMatch;chunk:IndexedChunk}>;signal?:AbortSignal}
export class SearchIndex {
  private recallRecorder?: (request:RecallRequest)=>Promise<boolean>;
  private recallErrors=0;
  private writeIndexErrors=0;
  private writeProjection:Promise<unknown>|undefined;
  private reconciliationNeeded=false;
  async acknowledgeWrite():Promise<boolean>{
    const deadline=Date.now()+1000;
    const work=(async()=>{
      do{
        const projection=this.writeProjection??=this.reindex({keywordOnly:true}).finally(()=>{this.writeProjection=undefined;});
        try{await projection;}catch{return false;}
        if(this.revision(this.documents())===this.generation)return true;
      }while(Date.now()<deadline);
      return false;
    })().catch(()=>false);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const ready=await Promise.race([work,new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),1000);})]);
      if(!ready){this.writeIndexErrors++;this.reconciliationNeeded=true;}
      return ready;
    }finally{clearTimeout(timer);}
  }
  setRecallRecorder(recorder: (request: RecallRequest)=>Promise<boolean>){this.recallRecorder=recorder;}
  recallErrorCount(){return this.recallErrors;}
  private serial = new Mutex();
  private sequence = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (reason: unknown) => void }>();
  private generation = '';
  private degradation?: string;
  private fault?: Error;
  private closed = false;
  private chunks = new Map<string, IndexedChunk>();
  private constructor(readonly notes: NoteRepository, readonly agents: string[], private worker: Worker, readonly embeddings?: Embeddings) {
    worker.on('message', message => { const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); if (message.error) pending.reject(new MemoryError('not_ready',message.error)); else pending.resolve(message.result); });
    const fail = (error: Error) => { this.fault=error; for (const pending of this.pending.values()) pending.reject(new MemoryError('not_ready','Search worker unavailable',{cause:error})); this.pending.clear(); };
    worker.on('error',fail); worker.on('exit',code=>{if (!this.closed) fail(new Error(`Search worker exited (${code})`));});
  }
  static async open(notes: NoteRepository, agents: string[], cacheRoot: string, embeddings?: Embeddings) {
    await mkdir(cacheRoot,{recursive:true});
    // Compiled JS is also used by integration tests, exercising the shipped worker.
    const worker = new Worker(new URL('./index-worker.js',import.meta.url),{workerData:{path:join(cacheRoot,'index.sqlite')}});
    return new SearchIndex(notes,[...agents].sort(compareCodePoints),worker,embeddings);
  }
  private call<T>(operation: string, payload: unknown): Promise<T> {
    if (this.closed || this.fault) return Promise.reject(new MemoryError('not_ready','Search worker unavailable'));
    const id=++this.sequence;
    return new Promise<T>((resolve,reject)=>{this.pending.set(id,{resolve,reject});this.worker.postMessage({id,operation,payload});});
  }
  private documents(snapshot:Snapshot=this.notes.store.snapshot()) {
    return this.agents.flatMap(agent=>this.notes.list(agent,snapshot).documents);
  }
  private revision(documents: ReturnType<SearchIndex['documents']>) { return sha256(JSON.stringify([this.embeddings?.identity ?? '',documents.map(doc=>[doc.agent,doc.path,doc.revision,doc.metadata.provenance])])); }
  private async reconcile(signal?: AbortSignal, keywordOnly = false) {
    signal?.throwIfAborted();
    if(this.closed||this.fault)throw new MemoryError('not_ready','Search worker unavailable');
    const docs = this.documents(); let generation=this.revision(docs);
    if (generation===this.generation && (!this.degradation || keywordOnly)) {this.reconciliationNeeded=false;return;}
    const chunks=projectDocuments(docs); this.degradation=undefined;
    if (this.embeddings && keywordOnly) this.degradation='Semantic projection pending';
    if (this.embeddings && !keywordOnly) {
      try {
        const vectors=await this.embeddings.embed(chunks.map(chunk=>chunk.text),signal);
        if (vectors.length!==chunks.length) throw new Error('Embedding count mismatch');
        let dimensions: number | undefined;
        for (const [index,vector] of vectors.entries()) {
          if (!vector.length || !vector.every(Number.isFinite) || !vector.some(value=>value!==0) || (dimensions!==undefined && vector.length!==dimensions)) throw new Error('Invalid embedding dimensions or values');
          dimensions=vector.length;chunks[index]!.vector=vector;
        }
      } catch (error) { signal?.throwIfAborted();this.degradation=String(error);for(const chunk of chunks) delete chunk.vector; }
    }
    signal?.throwIfAborted();
    generation=this.revision(docs);
    await this.call('replace',{chunks,generation,model:this.embeddings?.identity ?? ''});
    this.reconciliationNeeded=false;
    this.generation=generation;this.chunks=new Map(chunks.map(chunk=>[chunk.id,chunk]));
  }
  status() { return { ready: !!this.generation && !this.fault && !this.closed, generation: this.generation, chunks: this.chunks.size, mode: this.embeddings && !this.degradation ? 'hybrid' : 'keyword', degradation: this.degradation ?? null, recall_errors: this.recallErrors, indexing_errors: this.writeIndexErrors, reconciliation_pending: this.reconciliationNeeded }; }
  async reindex(options: { signal?: AbortSignal; keywordOnly?: boolean; force?: boolean } = {}) {
    return this.serial.run(async () => {
      options.signal?.throwIfAborted();
      if (options.force) this.generation = '';
      await this.reconcile(options.signal, options.keywordOnly);
      return this.status();
    });
  }
  async search(caller: string, input: SearchInput, signal?: AbortSignal, requestId?: string) {
    if (!this.agents.includes(caller)) throw new MemoryError('validation','Unknown caller agent');
    const agents=input.agents===undefined || input.agents==='self' ? [caller] : input.agents==='all' ? this.agents : [...new Set(input.agents)];
    if (!agents.length || agents.length>100 || agents.some(agent=>!this.agents.includes(agent))) throw new MemoryError('validation','Unknown or empty search scope');
    const tags=normalizeTags(input.tags??[]);const query=input.query.trim();const limit=input.limit??6;const minScore=input.min_score??0.35;
    if (!query || Array.from(query).length>4096 || !Number.isInteger(limit) || limit<1 || limit>50 || !Number.isFinite(minScore) || minScore<0 || minScore>1) throw new MemoryError('validation','Invalid search request');
    return this.serial.run(async()=>{
      for (let attempt=0;attempt<3;attempt++) {
        signal?.throwIfAborted(); await this.reconcile(signal);
        let vector: number[] | undefined;let degradation=this.degradation;
        const embeddingSpace=this.embeddings?.identity;
        if(this.embeddings&&!degradation) {
          try { [vector]=await this.embeddings.embed([query],signal);const stored=[...this.chunks.values()].find(chunk=>chunk.vector)?.vector;
            if (!vector?.length || !vector.every(Number.isFinite) || !vector.some(value=>value!==0) || (stored && stored.length!==vector.length)) throw new Error('Query embedding mismatch');
          } catch(error) {signal?.throwIfAborted();degradation=String(error);vector=undefined;}
        }
        if(embeddingSpace!==this.embeddings?.identity)continue;
        const response=await this.call<{generation:string;matches:WorkerMatch[]}>('search',{query,agents,tags,limit,minScore,vector,model:this.embeddings?.identity??''});
        signal?.throwIfAborted();
        const snapshot=this.notes.store.snapshot();
        if(this.revision(this.documents(snapshot))!==response.generation) continue;
        const matches=response.matches.map(({chunkId,...match})=>match);
        const result={matches,mode:vector?'hybrid' as const:'keyword' as const,truncated:false,recall_recorded:false,generation:response.generation,...(degradation?{degradation}:{})};
        while(Buffer.byteLength(JSON.stringify(result))>32768 && result.matches.length){result.matches.pop();result.truncated=true;}
        if(this.recallRecorder&&requestId){
          try{result.recall_recorded=await this.recallRecorder({caller,input,requestId,snapshot,matches:response.matches.slice(0,result.matches.length).map(match=>({match,chunk:this.chunks.get(match.chunkId)!})),signal});}
          catch(error){if(error instanceof MemoryError&&error.code==='conflict'&&error.message.includes('Idempotency'))throw error;this.recallErrors++;}
        }
        return result;
      }
      throw new MemoryError('not_ready','Memory changed repeatedly during search; retry');
    });
  }
  async close(){if(this.closed)return;this.closed=true;for(const pending of this.pending.values())pending.reject(new MemoryError('not_ready','Search index closed'));this.pending.clear();await this.worker.terminate();}
}
