import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { MarkdownStore, NoteRepository, DreamWorkspace, MemoryError } from '@oripoto/memory-core';
import { recordShortTermRecalls } from '../../memory-core/dist/upstream/short-term-promotion-record.js';
import { DreamRunner } from '../src/dreaming.js';
import { readDreamAttempts } from '../src/dream-activity.js';
import { buildContext } from '../src/context.js';
import { assertCarlosFactWrite } from '../src/carlos.js';
const history = { load: async () => [] } as never;
const logger = { info() {}, warn() {}, error() {} };
const upstream = { phases: { light: { enabled: false }, rem: { enabled: false }, deep: { enabled: true } } };
async function seed(store: MarkdownStore, scratchRoot: string, agent: string) {
  const notes = new NoteRepository(store);
  const note = await notes.write(agent, { operation: 'create', content: 'Move backups to S3 Glacier.' }, 'source', { sessionKind: 'interactive' });
  const scratch = await DreamWorkspace.create({ store, scratchRoot, agent });
  try {
    const line = (await readFile(join(scratch.root, note.path), 'utf8')).split('\n').findIndex(value => value === 'Move backups to S3 Glacier.') + 1;
    for (let day = 0; day < 3; day++) for (let query = 0; query < 3; query++) await recordShortTermRecalls({ workspaceDir: scratch.root, query: `backup schedule ${query}`, nowMs: Date.now() - day * 86400000, results: [{ path: note.path, startLine: line, endLine: line, score: 1, snippet: 'Move backups to S3 Glacier.', source: 'memory', provenance: { originClass: 'agent', sessionKind: 'interactive', observedAt: 1 } }] });
    await scratch.commit();
  } finally { await scratch.close(); }
}

it('keeps writes live during inference, retries fresh snapshots, coalesces a queued agent and isolates other agents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dream-runner-')); const store = await MarkdownStore.open(join(root, 'repo'));
  const notes = new NoteRepository(store); const scratchRoot = join(root, 'scratch');
  let calls = 0; const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
  const runner = new DreamRunner({ store, history, scratchRoot, agents: { a: {}, b: {} }, upstream, logger, conflictDelayMs: 1,
    complete: async request => { if (request.agentId === 'a' && calls++ === 0) { entered.resolve(); await resume.promise; } return { text: 'Invalid consolidation; use deterministic fallback.' }; },
  });
  try {
    await seed(store, scratchRoot, 'a'); await seed(store, scratchRoot, 'b');
    const a = runner.run('a'); expect(runner.run('a')).toBe(a); await entered.promise;
    const b = runner.run('b'); expect(runner.status('b')).toMatchObject({ queued: true, running: false });
    await notes.write('a', { operation: 'create', content: 'Foreground edit invalidates the old source generation.' }, 'foreground');
    resume.resolve();
    expect(await a).toMatchObject({ state: 'succeeded', attempts: 2, applied: 1 });
    expect(await b).toMatchObject({ state: 'succeeded', attempts: 1, applied: 1 });
    expect(notes.read('a', 'MEMORY.md').body).toContain('Glacier');
    expect(notes.read('b', 'MEMORY.md').body).toContain('Glacier');
    expect(await readdir(scratchRoot)).toEqual([]);
  } finally { resume.resolve(); await runner.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);

it('consolidates saved Carlos facts without a conversation machine or synthetic search recalls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dream-personal-')); const store = await MarkdownStore.open(join(root, 'repo'));
  const notes = new NoteRepository(store); const scratchRoot = join(root, 'scratch');
  const load = vi.fn(async () => { throw new Error('A personal bucket has no AgentsView conversation identity'); });
  const runner = new DreamRunner({ store, history: { load } as never, scratchRoot, agents: { carlos: { source: 'notes', timezone: 'America/Chicago' } }, upstream, logger, complete: async () => ({ text: 'Invalid inference; use loss-preserving deterministic fallback.' }) });
  try {
    const fact = await notes.write('carlos', { operation: 'create', content: 'Owner prefers encrypted backups.', tags: ['backup'] }, 'personal-a');
    await notes.write('carlos', { operation: 'create', content: 'Owner prefers restore drills on Fridays.', tags: ['schedule'] }, 'personal-b');
    const original = notes.read('carlos', fact.path).content;
    expect(runner.status('carlos').enabled).toBe(true); expect(runner.status('not-configured').enabled).toBe(false);
    const result = await runner.run('carlos'); expect(result.state).toBe('succeeded'); expect(result.applied).toBeGreaterThan(0);
    expect(load).not.toHaveBeenCalled();
    const curated = notes.read('carlos', 'MEMORY.md');
    expect(curated.body).toContain('encrypted backups'); expect(curated.body).toContain('restore drills');
    const { artifactEntries } = await import('@oripoto/memory-core');
    for (const [text, tag] of [['encrypted backups', 'backup'], ['restore drills', 'schedule']]) {
      const entry = artifactEntries('MEMORY.md', curated.body).find(value => value.text.includes(text!));
      expect(curated.entries.find(value => value.key === entry?.key)?.tags).toEqual([tag]);
    }
    expect(buildContext({ notes, agent: 'carlos' }).text).toContain('MEMORY.md');
    expect(notes.read('carlos', fact.path).content).toBe(original);
    expect(notes.list('nova').documents).toEqual([]);
    expect(() => assertCarlosFactWrite({ operation: 'append', path: 'MEMORY.md', content: 'Override curated facts' })).toThrow();
    expect(await readdir(scratchRoot)).toEqual([]);
  } finally { await runner.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);

it('cancels outstanding inference at the sweep deadline without publishing scratch fallback effects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dream-deadline-')); const store = await MarkdownStore.open(join(root, 'repo'));
  const scratchRoot = join(root, 'scratch'); let cancelled = false;
  // The sweep deadline is a wall-clock timer started before the workspace copy
  // and recall ranking, which alone can outlast a short deadline on a loaded
  // machine. Control the configured deadline and let it elapse only once
  // inference is outstanding, which is the case under test.
  const realTimeout = AbortSignal.timeout.bind(AbortSignal); const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 200 ? deadline.signal : realTimeout(ms));
  const runner = new DreamRunner({ store, history, scratchRoot, agents: { a: {} }, upstream, logger, deadlineMs: 200,
    complete: async (_request, signal) => {
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, { once: true });
        setImmediate(() => deadline.abort(new DOMException('The operation timed out.', 'TimeoutError')));
      });
      return { text: '' };
    },
  });
  try {
    await seed(store, scratchRoot, 'a'); const before = [...store.snapshot()];
    expect(await runner.run('a')).toMatchObject({ state: 'deferred', attempts: 1 });
    expect(timeout).toHaveBeenCalledWith(200);
    expect(cancelled).toBe(true);
    // A deferred run still records bounded activity metadata; memory content must be untouched.
    expect([...store.snapshot()].filter(([path]) => !path.startsWith('.state/dream-activity/'))).toEqual(before);
    expect(readDreamAttempts(store, 'a')).toHaveLength(1);
    expect(readDreamAttempts(store, 'a')[0]!).toMatchObject({ state: 'deferred', attempts: 1 });
    expect(await readdir(scratchRoot)).toEqual([]);
  } finally { timeout.mockRestore(); await runner.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);

it('defers after exactly three conflicts without publishing a stale diff', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dream-conflicts-')); const store = await MarkdownStore.open(join(root, 'repo'));
  const scratchRoot = join(root, 'scratch');
  const runner = new DreamRunner({ store, history, scratchRoot, agents: { a: {} }, upstream, logger, conflictDelayMs: 1, complete: async () => ({ text: 'Invalid consolidation.' }) });
  try {
    await seed(store, scratchRoot, 'a'); const before = [...store.snapshot()];
    const commit = vi.spyOn(store, 'commitAgentSnapshot').mockRejectedValue(new MemoryError('conflict', 'Injected competing generation'));
    expect(await runner.run('a')).toMatchObject({ state: 'deferred', attempts: 3, applied: 0 });
    expect(commit).toHaveBeenCalledTimes(3);
    expect([...store.snapshot()].filter(([path]) => !path.startsWith('.state/dream-activity/'))).toEqual(before);
    expect(readDreamAttempts(store, 'a')).toHaveLength(1);
    expect(readDreamAttempts(store, 'a')[0]!).toMatchObject({ state: 'deferred', attempts: 3 });
    expect(await readdir(scratchRoot)).toEqual([]);
    commit.mockRestore();
  } finally { await runner.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);
