import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MarkdownStore, NoteRepository, SearchIndex, createSearchRecallRecorder } from '@oripoto/memory-core';
import { GitSnapshots } from '../../src/git.js';
import { DreamWorkspace } from '../../../memory-core/src/dreaming/workspace.js';
import { rankShortTermPromotionCandidates } from '../../../memory-core/src/upstream/short-term-promotion.js';
const execute = promisify(execFile);
const options = { remote: 'origin', branch: 'main', push: true, intervalMs: 3600000 };
async function git(root: string, args: string[]) { return (await execute('git', args, { cwd: root })).stdout.trim(); }

it('creates scoped historical snapshots and restores tags, provenance and recall state without any SQLite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-')); const repo = join(root, 'repo');
  const store = await MarkdownStore.open(repo); const notes = new NoteRepository(store);
  const index = await SearchIndex.open(notes, ['a'], join(root, 'cache'));
  index.setRecallRecorder(createSearchRecallRecorder({ store, scratchRoot: join(root, 'scratch') }));
  const snapshots = new GitSnapshots(store, options);
  let restored: MarkdownStore | undefined; let rebuilt: SearchIndex | undefined;
  try {
    await snapshots.initialize();
    const note = await notes.write('a', { operation: 'create', content: 'Orchard backup storage uses Glacier.', tags: ['project-orchard'] }, 'create', { sessionKind: 'interactive' });
    const search = await index.search('a', { query: 'orchard', tags: ['project-orchard'], min_score: 0 }, undefined, 'recall'); expect(search.recall_recorded).toBe(false); await index.flushRecalls();
    const now = Date.now();
    for (const offset of [2, 1, 0]) for (const query of ['backup', 'storage', 'Glacier']) {
      vi.setSystemTime(now - offset * 86400000);
      expect((await index.search('a', { query, min_score: 0 }, undefined, `qualifying-${offset}-${query}`)).recall_recorded).toBe(false); await index.flushRecalls();
    }
    vi.useRealTimers();
    async function eligible(source: MarkdownStore) {
      const scratch = await DreamWorkspace.create({ store: source, agent: 'a', scratchRoot: join(root, 'eligibility') });
      try { return await rankShortTermPromotionCandidates({ workspaceDir: scratch.root, minScore: 0.75, minRecallCount: 3, minUniqueQueries: 3, nowMs: now }); }
      finally { await scratch.close(); }
    }
    const beforeEligibility = await eligible(store); expect(beforeEligibility).toHaveLength(1);
    await writeFile(join(repo, 'operator-unrelated.txt'), 'Never stage this file.');
    const first = await snapshots.snapshot(); expect(first.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(await snapshots.snapshot()).toEqual({ commit: null });
    const historical = [...store.snapshot()];
    await notes.write('a', { operation: 'replace', path: note.path, expected_revision: note.revision, content: 'The current destination changed.', tags: ['project-current'] }, 'replace');
    const second = await snapshots.snapshot(); expect(second.commit).not.toBe(first.commit);
    expect(snapshots.status()).toMatchObject({ mode: 'local-history-only', unpushed_count: 2, last_push: null });
    const tracked = await git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']);
    expect(tracked).not.toContain('operator-unrelated'); expect(tracked).not.toContain('.sqlite'); expect(tracked).not.toContain('.transactions');
    expect(await git(repo, ['log', '-1', '--format=%s'])).toMatch(/^Memory snapshot \d{4}-.*Z$/);
    const destination = join(root, 'restored'); await git(root, ['clone', '--no-local', repo, destination]); await git(destination, ['checkout', '--detach', first.commit!]);
    restored = await MarkdownStore.open(destination);
    expect(await eligible(restored)).toEqual(beforeEligibility);
    expect(new Map(restored.snapshot())).toEqual(new Map(historical));
    const restoredNotes = new NoteRepository(restored); expect(restoredNotes.read('a', note.path).metadata.provenance.originClass).toBe('agent');
    rebuilt = await SearchIndex.open(restoredNotes, ['a'], join(root, 'empty-restored-cache'));
    const result = await rebuilt.search('a', { query: 'orchard', tags: ['project-orchard'], min_score: 0 }); expect(result.matches).toHaveLength(1); expect(result.matches[0]!.revision).toBe(note.revision);
    expect([...restored.snapshot()].filter(([path]) => path.includes('/short-term-recall/'))).toHaveLength(1);
    expect(await readFile(join(repo, 'operator-unrelated.txt'), 'utf8')).toBe('Never stage this file.');
  } finally { vi.useRealTimers(); await snapshots.close(); await rebuilt?.close(); await restored?.close(); await index.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);

it('refuses operator staging and unfinished Git operations without changing history or origin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-state-')); const store = await MarkdownStore.open(root);
  const snapshots = new GitSnapshots(store, { ...options, push: false });
  try {
    await snapshots.initialize(); await snapshots.snapshot(); const before = await git(root, ['rev-parse', 'HEAD']);
    await git(root, ['remote', 'add', 'origin', 'git@example.invalid:memory.git']);
    await writeFile(join(root, 'operator.txt'), 'Operator staging.'); await git(root, ['add', 'operator.txt']);
    await expect(snapshots.snapshot()).rejects.toThrow('Unrelated');
    const restarted = new GitSnapshots(store, options); await expect(restarted.initialize()).rejects.toThrow('index must be clean'); await restarted.close();
    expect(await git(root, ['diff', '--cached', '--name-only'])).toBe('operator.txt'); expect(await git(root, ['rev-parse', 'HEAD'])).toBe(before);
    await writeFile(join(root, '.git', 'MERGE_HEAD'), before + '\n'); await expect(snapshots.snapshot()).rejects.toThrow('unfinished');
    expect(await git(root, ['remote', 'get-url', 'origin'])).toBe('git@example.invalid:memory.git');
  } finally { await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('retains local history through bounded push retries and stops pushes after a history rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-push-')); const store = await MarkdownStore.open(root);
  let attempts = 0; let rejection = false;
  const snapshots = new GitSnapshots(store, options, async () => {
    attempts++;
    throw Object.assign(new Error('Simulated transport failure'), { stdout: rejection ? '!\tHEAD:refs/heads/main\t[rejected] (fetch first)' : '', stderr: 'Connection unavailable' });
  });
  try {
    await snapshots.initialize(); await git(root, ['remote', 'add', 'origin', 'git@example.invalid:memory.git']);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Direct push makes the simulated transport settle before inspecting state.
    await snapshots.push(); expect(attempts).toBe(1); expect(snapshots.status()).toMatchObject({ mode: 'remote', requires_reconciliation: false, last_push: null });
    await vi.advanceTimersByTimeAsync(59999); expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1); await snapshots.push(); expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(300000); await snapshots.push(); expect(attempts).toBe(3);
    rejection = true;
    await vi.advanceTimersByTimeAsync(900000); await snapshots.push(); expect(attempts).toBe(4);
    expect(snapshots.status().requires_reconciliation).toBe(true);
    await vi.advanceTimersByTimeAsync(3600000); await snapshots.push(); expect(attempts).toBe(4);
    vi.useRealTimers();
    const snapshot = await snapshots.snapshot(); expect(snapshot.commit).toMatch(/^[a-f0-9]{40}$/);
    await new NoteRepository(store).write('a', { operation: 'create', content: 'Writes and local snapshots still work.' }, 'after-rejection');
    expect((await snapshots.snapshot()).commit).not.toBe(snapshot.commit); expect(attempts).toBe(4);
    expect(await git(root, ['remote', 'get-url', 'origin'])).toBe('git@example.invalid:memory.git');
  } finally { vi.useRealTimers(); await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('runs changed and unchanged snapshot ticks through a real bare remote, outage, and divergent history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-real-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), competing = join(root, 'competing');
  await git(root, ['init', '--bare', '--initial-branch=main', remote]);
  const store = await MarkdownStore.open(repo); const notes = new NoteRepository(store);
  let destination = remote; let attempts = 0;
  // Local transport is test-only. The persisted origin remains SSH throughout.
  const snapshots = new GitSnapshots(store, { ...options, intervalMs: 1000 }, async () => {
    attempts++;
    await git(repo, ['push', '--porcelain', destination, 'HEAD:refs/heads/main']);
    await git(repo, ['update-ref', 'refs/remotes/origin/main', await git(repo, ['rev-parse', 'HEAD'])]);
  });
  try {
    await snapshots.initialize(); await git(repo, ['remote', 'add', 'origin', 'git@example.invalid:memory.git']);
    await notes.write('a', { operation: 'create', content: 'A real transported orchard snapshot.' }, 'bare-note');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); snapshots.start();
    vi.advanceTimersByTime(1000); const first = await snapshots.snapshot(); await snapshots.push();
    expect(first.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(await git(remote, ['rev-parse', 'main'])).toBe(first.commit);
    expect(snapshots.status()).toMatchObject({ unpushed_count: 0, last_error: null });
    vi.advanceTimersByTime(1000); expect(await snapshots.snapshot()).toEqual({ commit: null }); await snapshots.push();
    expect(await git(remote, ['rev-list', '--count', 'main'])).toBe('1');
    destination = join(root, 'unavailable.git');
    await notes.write('a', { operation: 'create', content: 'A local write during a transport outage.' }, 'outage-note');
    vi.advanceTimersByTime(1000); const local = await snapshots.snapshot(); await snapshots.push();
    expect(local.commit).not.toBeNull(); expect(snapshots.status()).toMatchObject({ unpushed_count: 1, last_error: 'Remote push failed; local history preserved', requires_reconciliation: false });
    expect(await git(remote, ['rev-parse', 'main'])).toBe(first.commit);
    destination = remote; await snapshots.push();
    expect(await git(remote, ['rev-parse', 'main'])).toBe(local.commit);
    await git(root, ['clone', remote, competing]);
    await git(competing, ['config', 'user.name', 'Competing fixture']); await git(competing, ['config', 'user.email', 'fixture@localhost']);
    await writeFile(join(competing, 'competing.txt'), 'A genuine competing commit.');
    await git(competing, ['add', 'competing.txt']); await git(competing, ['commit', '-m', 'Competing remote writer']);
    await git(competing, ['push', 'origin', 'main']);
    const remoteHead = await git(remote, ['rev-parse', 'main']);
    await notes.write('a', { operation: 'create', content: 'A divergent but durable local write.' }, 'divergent-note');
    vi.advanceTimersByTime(1000); expect((await snapshots.snapshot()).commit).not.toBeNull(); await snapshots.push();
    expect(snapshots.status().requires_reconciliation).toBe(true);
    const rejectedAttempts = attempts; await snapshots.push(); expect(attempts).toBe(rejectedAttempts);
    expect(await git(remote, ['rev-parse', 'main'])).toBe(remoteHead);
    expect(await git(repo, ['remote', 'get-url', 'origin'])).toBe('git@example.invalid:memory.git');
  } finally { vi.useRealTimers(); await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);
