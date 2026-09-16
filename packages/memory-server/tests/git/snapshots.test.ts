import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MarkdownStore, NoteRepository } from '@oripoto/memory-core';
import { GitSnapshots } from '../../src/git.js';
import type { DreamManifest } from '../../src/dream-history.js';

const execute = promisify(execFile);
const options = { remote: 'origin', branch: 'main', push: true };
async function git(root: string, args: string[]) { return (await execute('git', args, { cwd: root })).stdout.trim(); }

it('replaces legacy history with a curated-only baseline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-migrate-'));
  await git(root, ['init', '--initial-branch=main']); await git(root, ['config', 'user.name', 'Legacy']); await git(root, ['config', 'user.email', 'legacy@localhost']);
  await writeFile(join(root, 'transcript.md'), 'raw conversation'); await git(root, ['add', 'transcript.md']); await git(root, ['commit', '-m', 'Legacy transcript']);
  const old = await git(root, ['rev-parse', 'HEAD']); const store = await MarkdownStore.open(root); const notes = new NoteRepository(store);
  await notes.write('nova', { operation: 'create', path: 'MEMORY.md', content: 'Curated fact.' }, 'fixture');
  await store.mutate(() => ({ changes: new Map([['agents/nova/.state/sessions/raw.md', 'private transcript state']]), result: undefined }));
  const snapshots = new GitSnapshots(store, options);
  try {
    await snapshots.initialize();
    expect(await git(root, ['config', '--local', '--get', 'memory.storage-schema'])).toBe('curated-v2');
    await expect(git(root, ['cat-file', '-e', old])).rejects.toThrow();
    expect((await git(root, ['ls-tree', '-r', '--name-only', 'HEAD'])).split('\n')).toEqual(['.gitignore', 'agents/nova/MEMORY.md']);
    expect(await git(root, ['log', '-1', '--format=%s'])).toBe('Curated memory baseline');
  } finally { await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('checkpoints only curated memory and makes exactly one commit per dream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-dream-')); const store = await MarkdownStore.open(root); const notes = new NoteRepository(store); const snapshots = new GitSnapshots(store, { ...options, push: false });
  try {
    await snapshots.initialize(); const baseline = await git(root, ['rev-list', '--count', 'HEAD']);
    const note = await notes.write('nova', { operation: 'create', content: 'First memory.' }, 'fixture');
    await store.mutate(() => ({ changes: new Map([['agents/nova/.state/events/private.md', 'not curated']]), result: undefined }));
    expect((await snapshots.checkpoint('Nightly checkpoint')).commit).toMatch(/^[a-f0-9]{40}$/);
    expect(await git(root, ['rev-list', '--count', 'HEAD'])).toBe(String(Number(baseline) + 1));
    const changed = await notes.write('nova', { operation: 'replace', path: note.path, expected_revision: note.revision, content: 'Second memory.' }, 'dream');
    const manifest: DreamManifest = { version: 1, run_id: '12345678-1234-4234-8234-123456789abc', agent: 'nova', trigger: 'scheduled', scheduled_at: '2026-09-15T08:00:00.000Z', started_at: '2026-09-15T08:00:00.000Z', completed_at: '2026-09-15T08:01:00.000Z', local_date: '2026-09-15', candidates: 1, applied: 1, degraded: 0, files: [{ path: `agents/nova/${note.path}`, operation: 'modified', before: note.body, after: changed.body }] };
    await snapshots.commitDream(manifest);
    expect(await git(root, ['rev-list', '--count', 'HEAD'])).toBe(String(Number(baseline) + 2));
    expect(await git(root, ['log', '-1', '--format=%s'])).toBe(`Dream nova 2026-09-15 ${manifest.run_id}`);
    expect(await git(root, ['ls-files', 'agents/nova/.state/events/private.md'])).toBe('');
  } finally { await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('refuses operator staging and unfinished Git operations without changing history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-state-')); const store = await MarkdownStore.open(root); const snapshots = new GitSnapshots(store, { ...options, push: false });
  try {
    await snapshots.initialize(); const before = await git(root, ['rev-parse', 'HEAD']);
    await writeFile(join(root, 'operator.txt'), 'Operator staging.'); await git(root, ['add', '-f', 'operator.txt']);
    await expect(snapshots.snapshot()).rejects.toThrow('Operator staging'); expect(await git(root, ['rev-parse', 'HEAD'])).toBe(before);
    await git(root, ['reset']); await writeFile(join(root, '.git', 'MERGE_HEAD'), before + '\n'); await expect(snapshots.snapshot()).rejects.toThrow('unfinished');
  } finally { await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('retains local history through bounded SSH push retries and stops after a rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-push-')); const store = await MarkdownStore.open(root); let attempts = 0; let rejection = false;
  const snapshots = new GitSnapshots(store, options, async () => { attempts++; throw Object.assign(new Error('Simulated transport failure'), { stdout: rejection ? '!\tHEAD:refs/heads/main\t[rejected] (fetch first)' : '' }); });
  try {
    await snapshots.initialize(); await git(root, ['remote', 'add', 'origin', 'git@example.invalid:memory.git']); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await snapshots.push(); expect(attempts).toBe(1); await vi.advanceTimersByTimeAsync(60000); await snapshots.push(); expect(attempts).toBe(2);
    rejection = true; await vi.advanceTimersByTimeAsync(300000); await snapshots.push(); expect(attempts).toBe(3); expect(snapshots.status().requires_reconciliation).toBe(true);
    await vi.advanceTimersByTimeAsync(3600000); await snapshots.push(); expect(attempts).toBe(3); expect(await git(root, ['remote', 'get-url', 'origin'])).toBe('git@example.invalid:memory.git');
  } finally { vi.useRealTimers(); await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('adds the configured SSH remote and refuses to rewrite a mismatched remote', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-remote-')); const store = await MarkdownStore.open(root);
  const url = 'ssh://git@example.test/owner/memory.git'; const snapshots = new GitSnapshots(store, { ...options, push: false, url });
  try {
    await snapshots.initialize(); expect(await git(root, ['remote', 'get-url', 'origin'])).toBe(url);
    await git(root, ['remote', 'set-url', 'origin', 'git@example.test:other/memory.git']);
    const restarted = new GitSnapshots(store, { ...options, push: false, url });
    try { await expect(restarted.initialize()).rejects.toThrow('does not match'); } finally { await restarted.close(); }
    expect(await git(root, ['remote', 'get-url', 'origin'])).toBe('git@example.test:other/memory.git');
  } finally { await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

it('loads a configured private key into an ephemeral SSH agent without a key file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-git-agent-')); const keyPath = join(root, 'fixture-key');
  await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
  const privateKey = await readFile(keyPath, 'utf8'); await rm(keyPath); await rm(keyPath + '.pub');
  const store = await MarkdownStore.open(root); let identityCount = 0;
  const snapshots = new GitSnapshots(store, { ...options, url: 'ssh://git@example.test/owner/memory.git' }, async socket => {
    const listing = await execute('ssh-add', ['-l'], { env: { ...process.env, SSH_AUTH_SOCK: socket } });
    identityCount = listing.stdout.trim().split('\n').filter(Boolean).length;
  }, privateKey);
  try {
    await snapshots.initialize(); await snapshots.push();
    expect(identityCount).toBe(1); expect(snapshots.status()).toMatchObject({ mode: 'remote', last_error: null }); expect(snapshots.status().last_push).not.toBeNull();
  } finally { await snapshots.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});
