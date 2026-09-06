import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { MarkdownStore } from '@oripoto/memory-core';
const execute = promisify(execFile);
export interface GitOptions { remote: string; branch: string; push: boolean; intervalMs: number }
export interface GitStatus { mode: 'local-history-only' | 'remote'; last_snapshot: string | null; last_push: string | null; last_error: string | null; unpushed_count: number; requires_reconciliation: boolean }
function sshUrl(value: string) { return /^ssh:\/\//.test(value) || /^(?:[^/@:\s]+@)?[^/:\s]+:[^\s]+$/.test(value); }
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }

export class GitSnapshots {
  private readonly state: GitStatus = { mode: 'local-history-only', last_snapshot: null, last_push: null, last_error: null, unpushed_count: 0, requires_reconciliation: false };
  private timer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private failures = 0;
  private pushing?: Promise<void>;
  private snapshotting?: Promise<{ commit: string | null }>;
  private stopped = false;
  private gitDir = '';
  constructor(private readonly store: MarkdownStore, private readonly options: GitOptions, private readonly testTransport?: () => Promise<void>) {}
  private async git(args: string[], timeout = 30000): Promise<string> {
    const env = { ...process.env };
    // The selected data checkout, not ambient Git overrides, owns every command.
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    const socket = join(homedir(), '.ssh', 'ssh_auth_sock');
    env.SSH_AUTH_SOCK = socket;
    env.GIT_SSH_COMMAND = `ssh -o BatchMode=yes -o IdentityAgent='${socket.replace(/'/g, "'\\''")}'`;
    env.GIT_TERMINAL_PROMPT = '0';
    const result = await execute('git', args, { cwd: this.store.root, env, timeout, maxBuffer: 4 * 1024 * 1024 });
    return result.stdout.trim();
  }
  private async quiet(args: string[]) { try { await this.git(args); return true; } catch (error) { if ((error as { code?: unknown }).code === 1) return false; throw error; } }
  private async validateOperationState() {
    for (const path of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock']) if (await exists(join(this.gitDir, path))) throw new Error('Memory Git checkout has an unfinished operation');
    if (await this.git(['symbolic-ref', '--short', 'HEAD']) !== this.options.branch) throw new Error('Memory Git branch does not match configuration');
  }
  async initialize() {
    await this.git(['check-ref-format', '--branch', this.options.branch]);
    if (!await exists(join(this.store.root, '.git'))) await this.git(['init', '--initial-branch', this.options.branch]);
    if (resolve(await this.git(['rev-parse', '--show-toplevel'])) !== resolve(this.store.root)) throw new Error('Memory root must be the Git checkout root');
    this.gitDir = await this.git(['rev-parse', '--absolute-git-dir']);
    await this.validateOperationState();
    if (!await this.quiet(['diff', '--cached', '--quiet'])) throw new Error('Memory Git index must be clean at startup');
    for (const [key, fallback] of [['user.name', 'Memory Service'], ['user.email', 'memory-service@localhost']]) {
      let value: string | undefined; try { value = await this.git(['config', '--get', key!]); } catch (error) { if ((error as { code?: unknown }).code !== 1) throw error; }
      if (!value) await this.git(['config', '--local', key!, fallback!]);
    }
    await this.store.mutate(snapshot => {
      const previous = snapshot.get('.gitignore') ?? '';
      const lines = ['/.transactions/', '*.memory-lock', '*.sqlite', '*.sqlite-shm', '*.sqlite-wal'];
      const missing = lines.filter(line => !previous.split('\n').includes(line));
      return { changes: new Map(missing.length ? [['.gitignore', previous + (previous && !previous.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n']] : []), result: undefined };
    });
    await this.remoteState(); await this.countUnpushed();
  }
  private async remoteState(): Promise<boolean> {
    const names = (await this.git(['remote'])).split('\n');
    if (!names.includes(this.options.remote)) { this.state.mode = 'local-history-only'; return false; }
    const urls = (await this.git(['remote', 'get-url', '--push', '--all', this.options.remote])).split('\n');
    if (urls.length !== 1 || !sshUrl(urls[0]!)) { this.state.mode = 'local-history-only'; this.state.last_error = 'Memory remote must have one SSH push URL'; return false; }
    this.state.mode = 'remote'; return true;
  }
  private async countUnpushed() {
    if (!await this.quiet(['rev-parse', '--verify', '--quiet', 'HEAD'])) { this.state.unpushed_count = 0; return; }
    const tracking = `refs/remotes/${this.options.remote}/${this.options.branch}`;
    const known = await this.quiet(['rev-parse', '--verify', '--quiet', tracking]);
    this.state.unpushed_count = Number(await this.git(['rev-list', '--count', known ? `${tracking}..HEAD` : 'HEAD']));
  }
  status(): GitStatus { return { ...this.state }; }
  snapshot(): Promise<{ commit: string | null }> {
    if (this.stopped) return Promise.reject(new Error('Snapshots are stopping'));
    if (this.snapshotting) return this.snapshotting;
    const task = this.store.barrier(async () => {
      await this.validateOperationState();
      if ((await readdir(join(this.store.root, '.transactions'))).length) throw new Error('Pending memory transaction blocks snapshot');
      // Reject unrelated staging without undoing any operator work.
      const staged = await this.git(['diff', '--cached', '--name-only', '-z']);
      if (staged.split('\0').some(path => path && path !== '.gitignore' && !path.startsWith('agents/') && !path.startsWith('.state/admin-jobs/'))) throw new Error('Unrelated Git staging blocks snapshot');
      const paths: string[] = [];
      for (const path of ['agents', '.state/admin-jobs', '.gitignore']) if (await exists(join(this.store.root, path)) || (await this.git(['ls-files', '--', path]))) paths.push(path);
      if (paths.length) await this.git(['add', '-A', '--', ...paths]);
      if (await this.quiet(['diff', '--cached', '--quiet'])) return { commit: null };
      const now = new Date().toISOString();
      await this.git(['commit', '-m', `Memory snapshot ${now}`]);
      this.state.last_snapshot = now;
      return { commit: await this.git(['rev-parse', 'HEAD']) };
    }).then(async result => { await this.countUnpushed(); if (this.options.push) void this.push().catch(() => {}); return result; }).catch(error => { this.state.last_error = 'Local memory snapshot failed'; throw error; }).finally(() => { this.snapshotting = undefined; });
    this.snapshotting = task; return task;
  }
  push(): Promise<void> {
    if (this.pushing) return this.pushing;
    if (this.stopped || !this.options.push || this.state.requires_reconciliation) return Promise.resolve();
    const task = this.performPush().finally(() => { this.pushing = undefined; });
    this.pushing = task; return task;
  }
  private async performPush() {
    try {
      if (!await this.remoteState()) return;
      if (this.testTransport) await this.testTransport();
      else {
      const socket = join(homedir(), '.ssh', 'ssh_auth_sock');
      if (!(await lstat(socket)).isSocket()) throw new Error('SSH agent unavailable');
      await execute('ssh-add', ['-l'], { env: { ...process.env, SSH_AUTH_SOCK: socket }, timeout: 10000 });
      await this.git(['-c', `remote.${this.options.remote}.mirror=false`, 'push', '--porcelain', this.options.remote, `HEAD:refs/heads/${this.options.branch}`], 60000);
      }
      this.state.last_push = new Date().toISOString(); this.state.last_error = null; this.failures = 0;
      if (this.retryTimer) clearTimeout(this.retryTimer); this.retryTimer = undefined;
      await this.countUnpushed();
    } catch (error) {
      const detail = String((error as { stderr?: string }).stderr ?? '') + String((error as { stdout?: string }).stdout ?? '');
      this.state.requires_reconciliation = /\[rejected\].*(?:non-fast-forward|fetch first)|non-fast-forward/i.test(detail);
      this.state.last_error = this.state.requires_reconciliation ? 'Remote history requires operator reconciliation' : 'Remote push failed; local history preserved';
      if (!this.state.requires_reconciliation && !this.stopped && !this.retryTimer) {
        const milliseconds = [60000, 300000, 900000][Math.min(this.failures++, 2)]!;
        this.retryTimer = setTimeout(() => { this.retryTimer = undefined; void this.push(); }, milliseconds); this.retryTimer.unref();
      }
    }
  }
  start() { if (this.timer || this.stopped) return; this.timer = setInterval(() => { void this.snapshot().catch(() => {}); }, this.options.intervalMs); this.timer.unref(); }
  async close() { this.stopped = true; if (this.timer) clearInterval(this.timer); if (this.retryTimer) clearTimeout(this.retryTimer); await Promise.allSettled([this.snapshotting, this.pushing]); }
}
