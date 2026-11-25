import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryError } from '../errors.js';
import type { Snapshot } from '../storage/store.js';
import { Mutex } from '../storage/mutex.js';
import { NoteRepository, type NoteDocument } from '../storage/notes.js';
import { decodeRecord, sha256, normalizeTags, compareCodePoints } from '../storage/markdown.js';
import { projectDocuments, type IndexedChunk } from './projection.js';
export interface Embeddings {
  readonly identity: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}
export interface SearchMatch { agent_id: string; path: string; id: string; revision: string; start_line: number; end_line: number; score: number; snippet: string; tags: string[] }
interface WorkerMatch extends SearchMatch { chunkId: string; provenance: IndexedChunk['provenance'] }
export interface SearchInput { query: string; agents?: 'self' | 'all' | string[]; tags?: string[]; limit?: number; min_score?: number }
export const DEFAULT_QUERY_EMBEDDING_TIMEOUT_MS = 2500;
export interface SearchIndexOptions { queryEmbeddingTimeoutMs?: number }
export interface RecallRequest {caller:string;input:SearchInput;requestId:string;snapshot:Snapshot;matches:Array<{match:SearchMatch;chunk:Pick<IndexedChunk,'provenance'>}>;signal?:AbortSignal}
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
        if(this.notes.store.projectionVersion===this.projectedVersion)return true;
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
  private projectedVersion = -1;
  private sourceDocuments = new Map<string, NoteDocument>();
  private sourceVersion = -1;
  private sourceMetadata = new Map<string, string>();
  private documentChunks = new Map<string, { signature: string; chunks: IndexedChunk[] }>();
  private lastUpdate = { upserted: 0, removed: 0, full: false };
  private initialProjection?: Promise<unknown>;
  private projectedModel = '';
  private projectedDimensions?: number;
  private projectedSnapshot: Snapshot = new Map();
  private background?: Promise<unknown>;
  private nextReconciliation = 0;
  private readers: Worker[] = [];
  private nextReader = 0;
  private activeSearches = 0;
  private recallTail: Promise<void> = Promise.resolve();
  private recallQueue = new Map<string, string>();
  private recallDropped = 0;
  private shutdown = new AbortController();
  private generationPublishing?: Promise<unknown>;
  private degradation?: string;
  private fault?: Error;
  private closed = false;
  private chunks = new Map<string, IndexedChunk>();
  /** Query embeddings share an upstream with bulk indexing. A search spends at
   * most this long on its query vector before answering from keywords alone,
   * so a saturated embedding provider cannot consume the caller's deadline. */
  private readonly queryEmbeddingTimeoutMs: number;
  private constructor(readonly notes: NoteRepository, readonly agents: string[], private worker: Worker, readonly embeddings?: Embeddings, options: SearchIndexOptions = {}) {
    const timeout = options.queryEmbeddingTimeoutMs ?? DEFAULT_QUERY_EMBEDDING_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new MemoryError('validation', 'Query embedding timeout must be a positive integer');
    this.queryEmbeddingTimeoutMs = timeout;
    this.attach(worker);
  }
  registerAgent(agent: string): void {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agent)) throw new MemoryError('validation', 'Invalid agent identity');
    if (!this.agents.includes(agent)) {
      this.agents.push(agent); this.agents.sort(compareCodePoints);
      this.sourceVersion = -1;
    }
  }
  private attach(worker: Worker) {
    worker.on('message', message => {
      const pending = this.pending.get(message.id); if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new MemoryError('not_ready', message.error)); else pending.resolve(message.result);
    });
    const fail = (error: Error) => {
      this.fault = error;
      for (const pending of this.pending.values()) pending.reject(new MemoryError('not_ready', 'Search worker unavailable', { cause: error }));
      this.pending.clear();
    };
    worker.on('error', fail);
    worker.on('exit', code => { if (!this.closed) fail(new Error(`Search worker exited (${code})`)); });
  }
  static async open(notes: NoteRepository, agents: string[], cacheRoot: string, embeddings?: Embeddings, options: SearchIndexOptions = {}) {
    await mkdir(cacheRoot, { recursive: true });
    const path = join(cacheRoot, 'index.sqlite');
    const worker = new Worker(new URL('./index-worker.js', import.meta.url), { workerData: { path } });
    let index: SearchIndex;
    try { index = new SearchIndex(notes, [...agents].sort(compareCodePoints), worker, embeddings, options); }
    catch (error) { await worker.terminate(); throw error; }
    for (const path of notes.store.snapshot().keys()) {
      const match = /^agents\/([a-z0-9][a-z0-9_-]{0,63})\//.exec(path);
      if (match) index.registerAgent(match[1]!);
    }
    try {
      await index.call('ready', {});
      for (let i = 0; i < Math.min(4, Math.max(2, availableParallelism() - 1)); i++) {
        const reader = new Worker(new URL('./index-worker.js', import.meta.url), { workerData: { path, reader: true } });
        index.attach(reader); index.readers.push(reader);
        await index.call('ready', {}, reader);
      }
      return index;
    } catch (error) { await index.close(); throw error; }
  }
  private call<T>(operation: string, payload: unknown, worker = this.worker): Promise<T> {
    if (this.closed || this.fault) return Promise.reject(new MemoryError('not_ready', 'Search worker unavailable'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => { this.pending.set(id, { resolve, reject }); worker.postMessage({ id, operation, payload }); });
  }
  private scheduleReindex() {
    if (!this.background && !this.closed && Date.now() >= this.nextReconciliation) {
      this.background = this.reindex({ signal: this.shutdown.signal }).catch(() => {
        this.writeIndexErrors++; this.reconciliationNeeded = true; this.nextReconciliation = Date.now() + 30000;
      }).finally(() => { if (this.degradation) this.nextReconciliation = Date.now() + 30000; this.background = undefined; });
    }
  }
  /** Drain accepted best-effort recall work before closing canonical storage. */
  async flushRecalls() { await this.recallTail; }
  private enqueueRecall(request: RecallRequest): boolean {
    const key = `${request.caller}:${request.requestId}`;
    const hash = sha256(JSON.stringify(request.input));
    const queued = this.recallQueue.get(key);
    if (queued !== undefined) {
      if (queued !== hash) throw new MemoryError('conflict', 'Idempotency key reused for a different search');
      return false;
    }
    const receipt = this.notes.store.read(`agents/${request.caller}/.state/records/search-receipts/${sha256(request.requestId)}.md`);
    if (receipt) {
      const record = decodeRecord(receipt);
      const value = record.value as { request_hash?: string; recorded?: boolean };
      if (record.agent !== request.caller || record.namespace !== 'search-receipt' || record.key !== request.requestId || value.request_hash !== hash)
        throw new MemoryError('conflict', 'Idempotency key reused for a different search');
      return value.recorded === true;
    }
    if (!request.matches.some(value => value.match.agent_id === request.caller)) return false;
    if (this.recallQueue.size >= 256) { this.recallDropped++; return false; }
    const recorder = this.recallRecorder!;
    this.recallQueue.set(key, hash);
    this.recallTail = this.recallTail.then(async () => {
      if (this.shutdown.signal.aborted) { this.recallDropped++; return; }
      // Recall bookkeeping must start from current state, but only credit evidence
      // whose source revision still matches the snapshot returned to the caller.
      const snapshot = this.notes.store.snapshot();
      const matches = request.matches.filter(({ match }) => {
        try { return this.notes.read(match.agent_id, match.path, snapshot).revision === match.revision; } catch { return false; }
      });
      if (!matches.some(value => value.match.agent_id === request.caller)) return;
      await recorder({ ...request, snapshot, matches, signal: this.shutdown.signal });
    }).catch(() => { this.recallErrors++; }).finally(() => { this.recallQueue.delete(key); });
    return false;
  }
  private documents(snapshot: Snapshot, version: number) {
    const changed = this.sourceVersion < 0 ? undefined : this.notes.store.projectionChanges(this.sourceVersion);
    if (!changed) {
      this.sourceDocuments = new Map(this.agents.flatMap(agent => this.notes.list(agent, snapshot).documents)
        .map(doc => [`agents/${doc.agent}/${doc.path}`, doc]));
    } else {
      const paths = new Set<string>();
      for (const path of changed) {
        if (!path.includes('/.state/')) paths.add(path);
        else {
          const source = this.sourceMetadata.get(path);
          if (source) paths.add(source);
          else if (path.includes('/.state/artifacts/')) {
            const bytes = snapshot.get(path);
            if (bytes) { const record = decodeRecord(bytes); paths.add(`agents/${record.agent}/${record.key}`); }
          }
        }
      }
      for (const path of paths) {
        const match = /^agents\/([^/]+)\/(.+)$/.exec(path);
        if (!match || !this.agents.includes(match[1]!)) continue;
        try { this.sourceDocuments.set(path, this.notes.read(match[1]!, match[2]!, snapshot)); }
        catch { this.sourceDocuments.delete(path); }
      }
    }
    this.sourceMetadata.clear();
    for (const [path, doc] of this.sourceDocuments) {
      this.sourceMetadata.set(`agents/${doc.agent}/.state/artifacts/${sha256(doc.path)}.md`, path);
      this.sourceMetadata.set(`agents/${doc.agent}/.state/records/memory-artifact-provenance/${sha256(`${sha256(doc.agent)}:${sha256(doc.path)}`)}.md`, path);
    }
    this.sourceVersion = version;
    return [...this.sourceDocuments.values()].sort((a,b) => compareCodePoints(a.agent,b.agent) || compareCodePoints(a.path,b.path));
  }
  private revision(documents: ReturnType<SearchIndex['documents']>) { return sha256(JSON.stringify([this.embeddings?.identity ?? '',documents.map(doc=>[doc.agent,doc.path,doc.revision,doc.metadata.provenance])])); }
  private async reconcile(signal?: AbortSignal, keywordOnly = false, force = false) {
    signal?.throwIfAborted();
    if(this.closed||this.fault)throw new MemoryError('not_ready','Search worker unavailable');
    const version = this.notes.store.projectionVersion;
    if (!force && version === this.projectedVersion && this.projectedModel === (this.embeddings?.identity ?? '') && (!this.degradation || keywordOnly)) return;
    const snapshot = this.notes.store.snapshot();
    const docs = this.documents(snapshot,version); let generation=this.revision(docs);
    if (!force && generation===this.generation && (!this.degradation || keywordOnly)) {this.reconciliationNeeded=false;this.projectedVersion=version;return;}
    const nextDocuments = new Map<string, { signature: string; chunks: IndexedChunk[] }>();
    const model = this.embeddings?.identity ?? '';
    for (const doc of docs) {
      const key = `${doc.agent}:${doc.path}`;
      const signature = sha256(JSON.stringify([doc.revision, doc.metadata.provenance, doc.entries]));
      const previous = this.documentChunks.get(key);
      const chunks = !force && previous?.signature === signature ? previous.chunks : projectDocuments([doc]);
      nextDocuments.set(key, { signature, chunks });
    }
    let chunks = [...nextDocuments.values()].flatMap(value => value.chunks);
    if (force || model !== this.projectedModel) chunks = chunks.map(({ vector, ...chunk }) => chunk);
    let degradation: string | undefined;
    if (this.embeddings && !keywordOnly) {
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = this.embeddings.identity;
          const missing = chunks.filter(chunk => !chunk.vector);
          if (!missing.length) break;
          const vectors = await this.embeddings.embed(missing.map(chunk => chunk.text), signal);
          if (vectors.length !== missing.length) throw new Error('Embedding count mismatch');
          const dimensions = vectors[0]?.length;
          if (vectors.some(vector => !vector.length || vector.length !== dimensions || !vector.every(Number.isFinite) || !vector.some(value => value !== 0))) throw new Error('Invalid embedding dimensions or values');
          if (before !== this.embeddings.identity && chunks.some(chunk => chunk.vector)) {
            chunks = chunks.map(({ vector, ...chunk }) => chunk);
            continue;
          }
          const added = new Map(missing.map((chunk, i) => [chunk.id, vectors[i]!]));
          chunks = chunks.map(chunk => added.has(chunk.id) ? { ...chunk, vector: added.get(chunk.id)! } : chunk);
          break;
        }
      } catch (error) { signal?.throwIfAborted(); degradation = String(error); }
    }
    if (this.embeddings && chunks.some(chunk => !chunk.vector)) degradation ??= 'Semantic projection pending';
    signal?.throwIfAborted();
    generation = this.revision(docs);
    const nextChunks = new Map(chunks.map(chunk => [chunk.id, chunk]));
    const full = force || !this.generation;
    const removed = full ? [] : [...this.chunks.keys()].filter(id => !nextChunks.has(id));
    const upserted = full ? chunks : chunks.filter(chunk => this.chunks.get(chunk.id) !== chunk);
    this.generationPublishing = this.call('replace', { chunks: upserted, removed, full, generation, model: this.embeddings?.identity ?? '' });
    try { await this.generationPublishing; } finally { this.generationPublishing = undefined; }
    this.lastUpdate = { upserted: upserted.length, removed: removed.length, full };
    for (const document of nextDocuments.values()) document.chunks = document.chunks.map(chunk => nextChunks.get(chunk.id)!);
    this.documentChunks = nextDocuments;
    this.reconciliationNeeded=false;
    this.projectedDimensions=chunks.find(chunk=>chunk.vector)?.vector?.length;
    this.projectedVersion=version;this.projectedSnapshot=snapshot;this.projectedModel=this.embeddings?.identity??'';this.degradation=degradation;
    this.generation=generation;this.chunks=new Map(chunks.map(chunk=>[chunk.id,chunk]));
  }
  status() { return { ready: !!this.generation && !this.fault && !this.closed, generation: this.generation, chunks: this.chunks.size, mode: this.embeddings && !this.degradation ? 'hybrid' : 'keyword', degradation: this.degradation ?? null, recall_errors: this.recallErrors, recall_pending: this.recallQueue.size, recall_dropped: this.recallDropped, reader_workers: this.readers.length, active_searches: this.activeSearches, last_update: this.lastUpdate, indexing_errors: this.writeIndexErrors, reconciliation_pending: this.reconciliationNeeded }; }
  async reindex(options: { signal?: AbortSignal; keywordOnly?: boolean; force?: boolean } = {}) {
    return this.serial.run(async () => {
      options.signal?.throwIfAborted();
      if (options.force) this.projectedVersion = -1;
      await this.reconcile(options.signal, options.keywordOnly, options.force);
      return this.status();
    });
  }
  async search(caller: string, input: SearchInput, signal?: AbortSignal, requestId?: string) {
    if (!this.agents.includes(caller)) throw new MemoryError('validation','Unknown caller agent');
    const agents=input.agents===undefined || input.agents==='self' ? [caller] : input.agents==='all' ? this.agents : [...new Set(input.agents)];
    if (!agents.length || agents.length>100 || agents.some(agent=>!this.agents.includes(agent))) throw new MemoryError('validation','Unknown or empty search scope');
    const tags=normalizeTags(input.tags??[]);const query=input.query.trim();const limit=input.limit??6;const minScore=input.min_score??0.35;
    if (!query || Array.from(query).length>4096 || !Number.isInteger(limit) || limit<1 || limit>50 || !Number.isFinite(minScore) || minScore<0 || minScore>1) throw new MemoryError('validation','Invalid search request');
    if (this.closed || this.fault) throw new MemoryError('not_ready', 'Search index unavailable');
    if (this.activeSearches >= 128) throw new MemoryError('saturated', 'Search capacity exhausted; retry');
    this.activeSearches++;
    try {
      // Only cold startup waits for a projection. Ready reads use a published
      // snapshot while the writer builds its successor in the background.
      if (!this.generation) { this.initialProjection ??= this.reindex({ signal: this.shutdown.signal }).finally(() => { this.initialProjection = undefined; }); await this.initialProjection; }
      if (this.notes.store.projectionVersion !== this.projectedVersion || this.degradation || this.projectedModel !== (this.embeddings?.identity ?? '')) this.scheduleReindex();
      {
        signal?.throwIfAborted();
        const generation = this.generation;
        const snapshot = this.projectedSnapshot;
        const model = this.projectedModel;
        const dimensions = this.projectedDimensions;
        let degradation = this.degradation;
        let vector: number[] | undefined;
        if (this.embeddings && !degradation && model === this.embeddings.identity) {
          const budget = AbortSignal.timeout(this.queryEmbeddingTimeoutMs);
          const embedSignal = signal ? AbortSignal.any([signal, budget]) : budget;
          try {
            [vector] = await withAbort(this.embeddings.embed([query], embedSignal), embedSignal);
            if (model !== this.embeddings.identity) {
              vector = undefined; degradation = 'Embedding space changed; semantic projection pending'; this.scheduleReindex();
            } else if (!vector?.length || (dimensions !== undefined && vector.length !== dimensions) || !vector.every(Number.isFinite) || !vector.some(value => value !== 0)) throw new Error('Query embedding mismatch');
          } catch (error) {
            signal?.throwIfAborted();
            degradation = budget.aborted ? `Query embedding exceeded ${this.queryEmbeddingTimeoutMs} ms; keyword results only` : String(error);
            vector = undefined;
          }
        }
        const reader = this.readers[this.nextReader++ % this.readers.length]!;
        const response = await this.call<{ generation: string; mode: 'hybrid' | 'keyword'; matches: WorkerMatch[] }>('search', { query, agents, tags, limit, minScore, vector, model, generation }, reader);
        signal?.throwIfAborted();
        const matches = response.matches.map(({ chunkId, provenance, ...match }) => match);
        const result = { matches, mode: response.mode, truncated: false, recall_recorded: false, generation: response.generation, ...(degradation ? { degradation } : {}) };
        while (Buffer.byteLength(JSON.stringify(result)) > 32768 && result.matches.length) { result.matches.pop(); result.truncated = true; }
        if (this.recallRecorder && requestId) result.recall_recorded = this.enqueueRecall({ caller, input, requestId, snapshot,
          matches: response.matches.slice(0, result.matches.length).map(match => ({ match, chunk: { provenance: match.provenance } })) });
        return result;
      }
    } finally { this.activeSearches--; }
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.shutdown.abort();
    for (const pending of this.pending.values()) pending.reject(new MemoryError('not_ready', 'Search index closed'));
    this.pending.clear();
    await Promise.all([this.worker, ...this.readers].map(worker => worker.terminate()));
    await Promise.allSettled([this.background, this.recallTail]);
  }
}
/** Settle with the operation, or reject as soon as the signal aborts, even if
 * the operation ignores the signal. A losing operation's rejection is consumed. */
function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  operation.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
