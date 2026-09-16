import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MarkdownStore } from '@oripoto/memory-core';
import { isCuratedMemoryPath, type DreamManifest } from './dream-history.js';

const execute = promisify(execFile);
const storageSchema = 'curated-v2';
const ignoreFile = `*
!/.gitignore
!/agents/
!/agents/*/
!/agents/*/MEMORY.md
!/agents/*/DREAMS.md
!/agents/*/memory/
!/agents/*/memory/**
`;

export interface GitOptions { remote: string; branch: string; push: boolean; url?: string }
export interface GitStatus { mode: 'local-history-only' | 'remote'; last_snapshot: string | null; last_push: string | null; last_error: string | null; unpushed_count: number; requires_reconciliation: boolean }
function sshUrl(value: string) { return /^ssh:\/\//.test(value) || /^(?:[^/@:\s]+@)?[^/:\s]+:[^\s]+$/.test(value); }
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
function failure(prefix: string, error: unknown) { const detail = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 200) : 'unknown error'; return `${prefix}: ${detail}`; }

export class GitSnapshots {
  private readonly state: GitStatus = { mode: 'local-history-only', last_snapshot: null, last_push: null, last_error: null, unpushed_count: 0, requires_reconciliation: false };
  private retryTimer?: NodeJS.Timeout;
  private failures = 0;
  private pushing?: Promise<void>;
  private commits: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private gitDir = '';
  private agent?: ChildProcess;
  private readonly agentSocket = join(tmpdir(), `memory-git-${randomUUID()}.sock`);
  constructor(private readonly store: MarkdownStore, private readonly options: GitOptions, private readonly testTransport?: (socket: string) => Promise<void>, private readonly privateKey?: string) {}
  private socket() { return this.privateKey ? this.agentSocket : join(homedir(), '.ssh', 'ssh_auth_sock'); }
  private async git(args: string[], timeout = 30000): Promise<string> {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    const socket = this.socket();
    env.SSH_AUTH_SOCK = socket; env.GIT_SSH_COMMAND = `ssh -o BatchMode=yes -o IdentityAgent='${socket.replace(/'/g, "'\\''")}'`; env.GIT_TERMINAL_PROMPT = '0';
    const result = await execute('git', args, { cwd: this.store.root, env, timeout, maxBuffer: 16 * 1024 * 1024 }); return result.stdout.trim();
  }
  private async quiet(args: string[]) { try { await this.git(args); return true; } catch (error) { if ((error as { code?: unknown }).code === 1) return false; throw error; } }
  private serial<T>(work: () => Promise<T>): Promise<T> { if (this.stopped) return Promise.reject(new Error('Memory Git history is stopping')); const task = this.commits.then(work, work); this.commits = task.catch(() => {}); return task; }
  private async validateOperationState() {
    for (const path of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock']) if (await exists(join(this.gitDir, path))) throw new Error('Memory Git checkout has an unfinished operation');
    if (await this.git(['symbolic-ref', '--short', 'HEAD']) !== this.options.branch) throw new Error('Memory Git branch does not match configuration');
  }
  async initialize() {
    await this.git(['check-ref-format', '--branch', this.options.branch]);
    const hadGit = await exists(join(this.store.root, '.git')); let schema = '';
    if (hadGit) try { schema = await this.git(['config', '--local', '--get', 'memory.storage-schema']); } catch (error) { if ((error as { code?: unknown }).code !== 1) throw error; }
    if (hadGit && schema !== storageSchema) await rm(join(this.store.root, '.git'), { recursive: true, force: true });
    if (!await exists(join(this.store.root, '.git'))) await this.git(['init', '--initial-branch', this.options.branch]);
    if (resolve(await this.git(['rev-parse', '--show-toplevel'])) !== resolve(this.store.root)) throw new Error('Memory root must be the Git checkout root');
    this.gitDir = await this.git(['rev-parse', '--absolute-git-dir']); await this.git(['config', '--local', 'memory.storage-schema', storageSchema]); await this.validateOperationState();
    if (!await this.quiet(['diff', '--cached', '--quiet'])) throw new Error('Memory Git index must be clean at startup');
    for (const [key, fallback] of [['user.name', 'Memory Service'], ['user.email', 'memory-service@localhost']]) {
      let value = ''; try { value = await this.git(['config', '--get', key!]); } catch (error) { if ((error as { code?: unknown }).code !== 1) throw error; }
      if (!value) await this.git(['config', '--local', key!, fallback!]);
    }
    if (this.options.url) {
      if (!sshUrl(this.options.url)) throw new Error('Memory remote URL must use SSH');
      const remotes = (await this.git(['remote'])).split('\n').filter(Boolean);
      if (!remotes.includes(this.options.remote)) await this.git(['remote', 'add', this.options.remote, this.options.url]);
      else {
        const urls = (await this.git(['remote', 'get-url', '--all', this.options.remote])).split('\n');
        if (urls.length !== 1 || urls[0] !== this.options.url) throw new Error('Configured memory remote does not match the existing checkout');
      }
    }
    await this.store.mutate(snapshot => ({ changes: new Map(snapshot.get('.gitignore') === ignoreFile ? [] : [['.gitignore', ignoreFile]]), result: undefined }));
    await this.checkpoint(hadGit && schema !== storageSchema ? 'Curated memory baseline' : 'Memory checkpoint'); await this.remoteState(); await this.countUnpushed();
  }
  private async remoteState(): Promise<boolean> {
    const names = (await this.git(['remote'])).split('\n'); if (!names.includes(this.options.remote)) { this.state.mode = 'local-history-only'; return false; }
    const urls = (await this.git(['remote', 'get-url', '--push', '--all', this.options.remote])).split('\n');
    if (urls.length !== 1 || !sshUrl(urls[0]!)) { this.state.mode = 'local-history-only'; this.state.last_error = 'Memory remote must have one SSH push URL'; return false; }
    this.state.mode = 'remote'; return true;
  }
  private async countUnpushed() {
    if (!await this.quiet(['rev-parse', '--verify', '--quiet', 'HEAD'])) { this.state.unpushed_count = 0; return; }
    const tracking = `refs/remotes/${this.options.remote}/${this.options.branch}`; const known = await this.quiet(['rev-parse', '--verify', '--quiet', tracking]);
    this.state.unpushed_count = Number(await this.git(['rev-list', '--count', known ? `${tracking}..HEAD` : 'HEAD']));
  }
  private async assertCleanIndex() { await this.validateOperationState(); if ((await this.git(['diff', '--cached', '--name-only', '-z'])).split('\0').some(Boolean)) throw new Error('Operator staging blocks curated memory history'); }
  private curatedPaths(): string[] { return [...this.store.snapshot().keys()].filter(isCuratedMemoryPath).sort(); }
  private async stage(paths: string[]) {
    const tracked = (await this.git(['ls-files', '-z'])).split('\0').filter(path => isCuratedMemoryPath(path)); const selected = [...new Set([...paths, ...tracked])];
    await this.git(['add', '-A', '--', '.gitignore', ...selected]);
  }
  status(): GitStatus { return { ...this.state }; }
  checkpoint(message = `Memory checkpoint ${new Date().toISOString()}`): Promise<{ commit: string | null }> {
    return this.serial(async () => {
      try {
        await this.assertCleanIndex(); await this.stage(this.curatedPaths()); if (await this.quiet(['diff', '--cached', '--quiet'])) return { commit: null };
        await this.git(['commit', '-m', message]); this.state.last_snapshot = new Date().toISOString(); this.state.last_error = null; await this.countUnpushed(); return { commit: await this.git(['rev-parse', 'HEAD']) };
      } catch (error) { this.state.last_error = failure('Local memory checkpoint failed', error); throw error; }
    });
  }
  snapshot() { return this.checkpoint(); }
  commitDream(manifest: DreamManifest): Promise<{ commit: string }> {
    return this.serial(async () => {
      try {
        await this.assertCleanIndex(); await this.stage(manifest.files.map(file => file.path)); await this.git(['commit', '--allow-empty', '-m', `Dream ${manifest.agent} ${manifest.local_date} ${manifest.run_id}`]);
        this.state.last_snapshot = manifest.completed_at; this.state.last_error = null; await this.countUnpushed(); return { commit: await this.git(['rev-parse', 'HEAD']) };
      } catch (error) { this.state.last_error = failure('Local dream commit failed', error); throw error; }
    });
  }
  push(): Promise<void> {
    if (this.pushing) return this.pushing; if (this.stopped || !this.options.push || this.state.requires_reconciliation) return Promise.resolve();
    const task = this.performPush().finally(() => { this.pushing = undefined; }); this.pushing = task; return task;
  }
  private async startPrivateAgent() {
    if (!this.privateKey || this.agent) return;
    const privateKey = this.privateKey;
    await rm(this.agentSocket, { force: true });
    let launchError: Error | undefined;
    const child = spawn('ssh-agent', ['-D', '-a', this.agentSocket], { stdio: 'ignore' }); this.agent = child;
    child.once('error', error => { launchError = error; });
    try {
      for (let attempt = 0; attempt < 100 && !await exists(this.agentSocket); attempt++) {
        if (launchError) throw launchError;
        if (child.exitCode !== null) throw new Error('Private memory SSH agent failed to start');
        await new Promise(resolvePromise => setTimeout(resolvePromise, 10));
      }
      if (!await exists(this.agentSocket)) throw new Error('Private memory SSH agent socket was not created');
      await new Promise<void>((resolvePromise, reject) => {
        const addition = spawn('ssh-add', ['-'], { env: { ...process.env, SSH_AUTH_SOCK: this.agentSocket }, stdio: ['pipe', 'ignore', 'pipe'] });
        let error = '';
        addition.stderr!.on('data', chunk => { if (error.length < 4096) error += String(chunk); });
        addition.once('error', reject);
        addition.once('close', code => code === 0 ? resolvePromise() : reject(new Error(`Private memory SSH key was rejected${error ? ': ' + error.trim().slice(0, 200) : ''}`)));
        addition.stdin!.end(privateKey.endsWith('\n') ? privateKey : privateKey + '\n');
      });
    } catch (error) {
      child.kill('SIGTERM'); this.agent = undefined; await rm(this.agentSocket, { force: true }); throw error;
    }
  }
  private async performPush() {
    try {
      await this.commits; if (!await this.remoteState()) return;
      if (this.privateKey) await this.startPrivateAgent();
      if (this.testTransport) await this.testTransport(this.socket());
      else { await this.startPrivateAgent(); const socket = this.socket(); if (!(await lstat(socket)).isSocket()) throw new Error('SSH agent unavailable'); await execute('ssh-add', ['-l'], { env: { ...process.env, SSH_AUTH_SOCK: socket }, timeout: 10000 }); await this.git(['-c', `remote.${this.options.remote}.mirror=false`, 'push', '--porcelain', this.options.remote, `HEAD:refs/heads/${this.options.branch}`], 60000); }
      this.state.last_push = new Date().toISOString(); this.state.last_error = null; this.failures = 0; if (this.retryTimer) clearTimeout(this.retryTimer); this.retryTimer = undefined; await this.countUnpushed();
    } catch (error) {
      const detail = String((error as { stderr?: string }).stderr ?? '') + String((error as { stdout?: string }).stdout ?? ''); this.state.requires_reconciliation = /\[rejected\].*(?:non-fast-forward|fetch first)|non-fast-forward/i.test(detail);
      this.state.last_error = this.state.requires_reconciliation ? 'Remote history requires operator reconciliation' : failure('Remote push failed; local history preserved', error);
      if (!this.state.requires_reconciliation && !this.stopped && !this.retryTimer) { const milliseconds = [60000, 300000, 900000][Math.min(this.failures++, 2)]!; this.retryTimer = setTimeout(() => { this.retryTimer = undefined; void this.push(); }, milliseconds); this.retryTimer.unref(); }
    }
  }
  async close() { this.stopped = true; if (this.retryTimer) clearTimeout(this.retryTimer); await Promise.allSettled([this.commits, this.pushing]); this.agent?.kill('SIGTERM'); await rm(this.agentSocket, { force: true }); }
}
