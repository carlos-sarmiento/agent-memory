import { mkdir, readdir, readFile, realpath, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { lock } from 'proper-lockfile';
import { z } from 'zod';
import { MemoryError } from '../errors.js';
import { atomicWrite, durableRemove, syncDirectory } from './atomic.js';
import { canonicalTarget, safePath } from './paths.js';
import { decodeRecord, encodeRecord, sha256 } from './markdown.js';
import { Mutex } from './mutex.js';

const changeSchema = z.strictObject({ path: z.string(), old_hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(), content: z.string().nullable() });
const transactionSchema = z.strictObject({ version: z.literal(1), id: z.string().uuid(), created_at: z.string().datetime(), changes: z.array(changeSchema).min(1) });
type Transaction = z.infer<typeof transactionSchema>;
export type Changes = ReadonlyMap<string, string | null>;
export type Snapshot = ReadonlyMap<string, string>;
export interface Mutation<T> { changes: Changes; result: T }
export interface AgentCommitHooks {
  beforeCommit?: () => Promise<void> | void;
  afterCommit?: () => Promise<void> | void;
}
export interface StoreOptions {
  /** Fault-injection boundary used by child-process crash tests. */
  onBoundary?: (boundary: 'refresh-loaded' | 'prepared' | 'installed' | 'completed', index: number) => Promise<void> | void;
  /** Runtime writer lease; defaults are production values. */
  lease?: { stale: number; update: number };
  /** Ignore retired paths while rolling forward an otherwise valid journal. */
  ignoreRecoveryChange?: (path: string) => boolean;
}

const missing = Symbol('missing');
type PriorValue = string | typeof missing;

// The newest generation reads the canonical map directly. When it advances,
// retain only the replaced preimages so existing readers still see their
// immutable generation without cloning every canonical entry on every write.
class ImmutableSnapshot implements ReadonlyMap<string, string> {
  private next?: ImmutableSnapshot;
  private prior?: ReadonlyMap<string, PriorValue>;
  constructor(private readonly source: Map<string, string>, private readonly generationSize = source.size) {}
  advance(changes: ReadonlyArray<{ path: string; content: string | null }>): ImmutableSnapshot {
    if (this.next) throw new MemoryError('storage', 'Memory snapshot generation was already advanced');
    const prior = new Map<string, PriorValue>(); let size = this.generationSize;
    for (const change of changes) {
      const existed = this.source.has(change.path);
      prior.set(change.path, existed ? this.source.get(change.path)! : missing);
      if (existed && change.content === null) size--;
      else if (!existed && change.content !== null) size++;
    }
    this.prior = prior;
    return this.next = new ImmutableSnapshot(this.source, size);
  }
  get size(): number { return this.generationSize; }
  get(key: string): string | undefined {
    let generation: ImmutableSnapshot = this;
    while (generation.next) {
      if (generation.prior!.has(key)) { const value = generation.prior!.get(key)!; return value === missing ? undefined : value; }
      generation = generation.next;
    }
    return generation.source.get(key);
  }
  has(key: string): boolean {
    let generation: ImmutableSnapshot = this;
    while (generation.next) {
      if (generation.prior!.has(key)) return generation.prior!.get(key)! !== missing;
      generation = generation.next;
    }
    return generation.source.has(key);
  }
  private *historicalEntries(): Generator<[string, string]> {
    const prior = new Map<string, PriorValue>(); let generation: ImmutableSnapshot = this;
    while (generation.next) {
      for (const [key, value] of generation.prior!) if (!prior.has(key)) prior.set(key, value);
      generation = generation.next;
    }
    for (const [key, current] of generation.source) {
      const value = prior.get(key);
      if (value !== missing) yield [key, value ?? current];
      prior.delete(key);
    }
    for (const [key, value] of prior) if (value !== missing) yield [key, value];
  }
  entries(): MapIterator<[string, string]> { return this.next ? this.historicalEntries() : this.source.entries(); }
  keys(): MapIterator<string> {
    if (!this.next) return this.source.keys();
    const entries = this.historicalEntries();
    return (function* (): Generator<string, undefined> { for (const [key] of entries) yield key; return undefined; })();
  }
  values(): MapIterator<string> {
    if (!this.next) return this.source.values();
    const entries = this.historicalEntries();
    return (function* (): Generator<string, undefined> { for (const [, value] of entries) yield value; return undefined; })();
  }
  forEach(callback: (value: string, key: string, map: ReadonlyMap<string, string>) => void, thisArg?: unknown): void {
    for (const [key, value] of this) callback.call(thisArg, value, key, this);
  }
  [Symbol.iterator](): MapIterator<[string, string]> { return this.entries(); }
}

function immutableSnapshot(source: Map<string, string>): ImmutableSnapshot { return new ImmutableSnapshot(source); }

export class MarkdownStore {
  private readonly receiptFlights=new Map<string,{hash:string;promise:Promise<unknown>}>();
  readonly root: string;
  private readonly mutex = new Mutex();
  private files = new Map<string, string>();
  private published = immutableSnapshot(this.files);
  private searchVersion = 0;
  private projectionHistory: Array<{ version: number; paths: string[] }> = [];
  projectionChanges(since: number): string[] | undefined {
    this.assertHealthy();
    if (since === this.searchVersion) return [];
    if (since < (this.projectionHistory[0]?.version ?? this.searchVersion + 1) - 1) return;
    return [...new Set(this.projectionHistory.filter(change => change.version > since).flatMap(change => change.paths))];
  }
  private changedProjection(paths: string[]) {
    const searchable = paths.filter(path => this.searchable(path));
    if (!searchable.length) return;
    this.projectionHistory.push({ version: ++this.searchVersion, paths: searchable });
    if (this.projectionHistory.length > 64) this.projectionHistory.shift();
  }
  /** Changes to searchable documents or their attribution, excluding recall/session records. */
  get projectionVersion(): number { this.assertHealthy(); return this.searchVersion; }
  private searchable(path: string): boolean {
    return /^agents\/[^/]+\/(?:MEMORY\.md$|DREAMS\.md$|memory\/|\.state\/(?:artifacts\/|records\/memory-artifact-provenance\/))/.test(path);
  }
  private exclusions: Array<{ path: string; message: string }> = [];
  diagnostics(): Array<{ path: string; message: string }> { return this.exclusions.map(value => ({ ...value })); }
  private releaseLock?: () => Promise<void>;
  private fault?: Error;
  private closed = false;
  private constructor(root: string, private readonly options: StoreOptions) { this.root = root; }
  static async open(root: string, options: StoreOptions = {}): Promise<MarkdownStore> {
    await mkdir(resolve(root), { recursive: true });
    const canonical = await realpath(root);
    const store = new MarkdownStore(canonical, options);
    try {
      store.releaseLock = await lock(canonical, {
        realpath: false, lockfilePath: `${canonical}.memory-lock`, retries: 0,
        stale: options.lease?.stale ?? 10000, update: options.lease?.update ?? 2000,
        onCompromised: error => { store.fault = error; },
      });
      await mkdir(join(canonical, '.transactions'), { recursive: true });
      const journalInfo = await lstat(join(canonical, '.transactions'));
      if (journalInfo.isSymbolicLink() || !journalInfo.isDirectory()) throw new MemoryError('forbidden', 'Invalid transaction directory');
      await syncDirectory(canonical);
      await store.recover();
      store.publish(await store.load());
      return store;
    } catch (error) { await store.releaseLock?.().catch(() => {}); throw error; }
  }
  private assertHealthy(): void {
    if (this.closed) throw new MemoryError('not_ready', 'Memory store is closed');
    if (this.fault) throw new MemoryError('storage', 'Memory store requires recovery', { cause: this.fault });
  }
  private publish(files: Map<string, string>) { this.files = files; this.published = immutableSnapshot(files); }
  snapshot(): Snapshot { this.assertHealthy(); return this.published; }
  read(path: string): string | undefined { this.assertHealthy(); return this.files.get(canonicalTarget(path)); }
  async barrier<T>(work: () => Promise<T>): Promise<T> { return this.mutex.run(async () => { this.assertHealthy(); return work(); }); }
  async refresh(): Promise<void> {
    const observed = this.published; const next = await this.load();
    await this.options.onBoundary?.('refresh-loaded', 0);
    await this.barrier(async () => {
      // A concurrent canonical write is newer than this filesystem scan. Leave
      // that generation published and let the next reconciliation scan retry.
      if (this.published !== observed) return;
      this.changedProjection([...new Set([...this.files.keys(), ...next.keys()])].filter(path => this.files.get(path) !== next.get(path)));
      this.publish(next);
    });
  }
  async mutate<T>(build: (snapshot: Snapshot) => Mutation<T> | Promise<Mutation<T>>, options: { acknowledgePrepared?: boolean; afterCommit?: () => Promise<void> | void } = {}): Promise<T> {
    return this.barrier(async () => {
      const mutation = await build(this.published);
      const changes = [...mutation.changes].map(([path, content]) => ({ path: canonicalTarget(path), content, old_hash: this.files.has(path) ? sha256(this.files.get(path)!) : null }))
        .filter(change => change.content === null ? change.old_hash !== null : sha256(change.content) !== change.old_hash)
        .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      if (!changes.length) return mutation.result;
      const transaction: Transaction = { version: 1, id: randomUUID(), created_at: new Date().toISOString(), changes };
      // Verify the entire preimage before making a durable commitment.
      for (const change of changes) {
        const current = await this.diskContent(change.path);
        if ((current === null ? null : sha256(current)) !== change.old_hash) throw new MemoryError('conflict', 'Memory files changed outside the active generation');
      }
      const journal = join(this.root, '.transactions', `${transaction.id}.md`);
      let prepared=false;
      try {
        await atomicWrite(journal, encodeRecord('@service', 'transaction', transaction.id, transaction));
        prepared=true;
        await this.options.onBoundary?.('prepared', 0);
        await this.install(transaction);
        await durableRemove(journal);
        await this.options.onBoundary?.('completed', changes.length);
      } catch (error) {
        // A prepared transaction may already have installed postimages. Never
        // let callers retry against the old generation in this process.
        this.fault = error instanceof Error ? error : new Error(String(error));
        // A durable prepared receipt will roll forward on restart. This option
        // is only used to finalize an already-committed write acknowledgment.
        if(options.acknowledgePrepared&&prepared)return mutation.result;
        throw new MemoryError('storage', 'Memory transaction interrupted; restart to recover its outcome', { cause: error });
      }
      const next = this.published.advance(changes);
      for (const change of changes) { if (change.content === null) this.files.delete(change.path); else this.files.set(change.path, change.content); }
      this.changedProjection(changes.map(change => change.path));
      this.published = next;
      await options.afterCommit?.();
      return mutation.result;
    });
  }
  async commitAgentSnapshot(agent: string, expected: Snapshot, changes: Changes, signal?: AbortSignal, hooks: AgentCommitHooks = {}): Promise<void> {
    const prefix = `agents/${agent}/`;
    await this.mutate(async current => {
      signal?.throwIfAborted();
      const before = new Map([...expected].filter(([path]) => path.startsWith(prefix)));
      const now = new Map([...current].filter(([path]) => path.startsWith(prefix)));
      if (before.size !== now.size || [...before].some(([path, value]) => now.get(path) !== value)) throw new MemoryError('conflict', 'Dream source changed before commit');
      if ([...changes.keys()].some(path => !path.startsWith(prefix))) throw new MemoryError('forbidden', 'Dreaming cannot modify another namespace');
      await hooks.beforeCommit?.();
      return { changes, result: undefined };
    }, { afterCommit: hooks.afterCommit });
  }
  async idempotent<T>(agent: string, key: string, request: unknown, build: (snapshot: Snapshot) => Mutation<T> | Promise<Mutation<T>>, finish?: (result:T)=>Promise<T>): Promise<T> {
    const path = `agents/${agent}/.state/receipts/${sha256(key)}.md`;
    const requestHash = sha256(JSON.stringify(request));
    const flight=this.receiptFlights.get(path);
    if(flight){if(flight.hash!==requestHash)throw new MemoryError('conflict','Idempotency key was already used with another request');return flight.promise as Promise<T>;}
    const task=(async()=>{
      let created=false;
      const response=await this.mutate(async snapshot => {
        const existing = snapshot.get(path);
        if (existing) {
          const receipt = decodeRecord(existing);
          const parsed = z.strictObject({ request_hash: z.string(), response: z.unknown() }).parse(receipt.value);
          if (receipt.agent !== agent || receipt.key !== key || parsed.request_hash !== requestHash) throw new MemoryError('conflict', 'Idempotency key was already used with another request');
          return { changes: new Map(), result: parsed.response as T };
        }
        const mutation = await build(snapshot);
        const changes = new Map(mutation.changes);
        if (changes.has(path)) throw new MemoryError('storage', 'Mutation attempted to overwrite its receipt');
        changes.set(path, encodeRecord(agent, 'receipt', key, { request_hash: requestHash, response: mutation.result }));
        created=true;
        return { changes, result: mutation.result };
      });
      if(!created||!finish)return response;
      let final:T;
      try{final=await finish(response);}catch{return response;}
      if(JSON.stringify(final)===JSON.stringify(response))return response;
      try{
        return await this.mutate(snapshot=>{
          const receipt=decodeRecord(snapshot.get(path)!);const prior=receipt.value as {request_hash:string;response:unknown};
          if(receipt.agent!==agent||receipt.key!==key||prior.request_hash!==requestHash||JSON.stringify(prior.response)!==JSON.stringify(response))throw new MemoryError('conflict','Write receipt changed before acknowledgment');
          return {changes:new Map([[path,encodeRecord(agent,'receipt',key,{request_hash:requestHash,response:final})]]),result:final};
        },{acknowledgePrepared:true});
      }catch{return response;}
    })();
    this.receiptFlights.set(path,{hash:requestHash,promise:task});
    try{return await task;}finally{this.receiptFlights.delete(path);}
  }
  private async diskContent(relative: string): Promise<string | null> {
    const path = await safePath(this.root, relative);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  private async install(transaction: Transaction, recovering = false): Promise<void> {
    const changes = transaction.changes.filter(change => {
      canonicalTarget(change.path);
      return !recovering || !this.options.ignoreRecoveryChange?.(change.path);
    });
    // Preflight *all* paths before recovery writes any one of them.
    for (const change of changes) {
      const current = await this.diskContent(change.path);
      const hash = current === null ? null : sha256(current);
      const nextHash = change.content === null ? null : sha256(change.content);
      if (hash !== change.old_hash && hash !== nextHash) throw new MemoryError('storage', `Unexplained preimage for ${change.path}`);
    }
    for (const [index, change] of changes.entries()) {
      const path = await safePath(this.root, change.path, true);
      if (change.content === null) await durableRemove(path);
      else await atomicWrite(path, change.content);
      await this.options.onBoundary?.('installed', index);
    }
  }
  private async recover(): Promise<void> {
    const journalRoot = join(this.root, '.transactions');
    const entries = (await readdir(journalRoot, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.endsWith('.tmp') && entry.isFile()) { await durableRemove(join(journalRoot, entry.name)); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.md')) throw new MemoryError('storage', 'Unexpected transaction journal entry');
      const path = await safePath(this.root, `.transactions/${entry.name}`);
      const record = decodeRecord(await readFile(path, 'utf8'));
      const transaction = transactionSchema.parse(record.value);
      if (record.namespace !== 'transaction' || record.key !== transaction.id || entry.name !== `${transaction.id}.md`) throw new MemoryError('storage', 'Invalid transaction journal identity');
      if (new Set(transaction.changes.map(c => c.path)).size !== transaction.changes.length) throw new MemoryError('storage', 'Duplicate journal target');
      await this.install(transaction, true);
      await durableRemove(path);
    }
  }
  private async load(): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const diagnostics: Array<{ path: string; message: string }> = [];
    const visit = async (prefix: string): Promise<void> => {
      const absolute = join(this.root, prefix);
      let entries;
      try { entries = await readdir(absolute, { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        const path = `${prefix}/${entry.name}`;
        if (entry.isSymbolicLink()) { diagnostics.push({ path, message: 'Symbolic link excluded' }); continue; }
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          try { const content = await this.diskContent(path); if (content !== null) files.set(path, content); }
          catch (error) {
            // Ordinary source edits must evict stale indexed text. Corrupt durable
            // state instead stops startup so recall/receipts are never reset.
            if ((error as NodeJS.ErrnoException).code !== 'ERR_ENCODING_INVALID_ENCODED_DATA' || path.includes('/.state/') || path.startsWith('.state/')) throw error;
            diagnostics.push({ path, message: 'Invalid UTF-8 source excluded' });
          }
        }
      }
    };
    // Avoid following a symlink used as one of the top-level namespaces.
    for (const prefix of ['agents', '.state']) {
      try { const info = await lstat(join(this.root, prefix)); if (!info.isDirectory() || info.isSymbolicLink()) throw new MemoryError('forbidden', 'Invalid memory namespace root'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      await visit(prefix);
    }
    const ignore = await this.diskContent('.gitignore'); if (ignore !== null) files.set('.gitignore', ignore);
    this.exclusions = diagnostics;
    return files;
  }
  async close(): Promise<void> {
    await this.mutex.run(async () => { if (this.closed) return; this.closed = true; await this.releaseLock?.(); });
  }
}
