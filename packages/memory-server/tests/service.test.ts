import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify } from 'yaml';
import { expect, it, vi } from 'vitest';
import { MemoryClient } from '@oripoto/memory-client';
const execute = promisify(execFile);
async function freePort() { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; }

it('boots the compiled CLI, serves both auth surfaces, runs admin import/reindex/snapshot/get and shuts down cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-service-')); const cli = resolve('packages/memory-server/dist/cli.js');
  const token = randomBytes(32).toString('base64url'); const adminToken = randomBytes(32).toString('base64url');
  const configPath = join(root, 'service.yaml'); const port = await freePort(); let adminPort = await freePort(); while (adminPort === port) adminPort = await freePort();
  await writeFile(join(root, 'agent-token'), token); await writeFile(join(root, 'admin-token'), adminToken);
  await writeFile(configPath, stringify({ repository_root: join(root, 'repo'), cache_root: join(root, 'cache'), bind: { host: '127.0.0.1', port }, admin: { port: adminPort, token_file: join(root, 'admin-token') }, agents: { a: { token_file: join(root, 'agent-token') } }, dreaming: { enabled: false }, git: { push: false } }));
  await mkdir(join(root, 'cache', 'dream-scratch', 'abandoned'), { recursive: true }); await writeFile(join(root, 'cache', 'dream-scratch', 'abandoned', 'stale.md'), 'Discard me.');
  const child = spawn(process.execPath, [cli, '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', part => { stderr += part; }); const exited = once(child, 'exit');
  const command = async (name: string, ...args: string[]) => JSON.parse((await execute(process.execPath, [cli, name, '--config', configPath, ...args], { timeout: 20000 })).stdout);
  try {
    await new Promise<void>((resolve, reject) => { let output = ''; const timer = setTimeout(() => reject(new Error('Service startup timed out: ' + stderr)), 10000); child.once('exit', () => { clearTimeout(timer); reject(new Error('Service exited before readiness: ' + stderr)); }); child.stdout.on('data', part => { output += part; if (output.includes('memory-service.ready')) { clearTimeout(timer); resolve(); } }); });
    const base = `http://127.0.0.1:${port}`; const adminBase = `http://127.0.0.1:${adminPort}`;
    expect((await fetch(base + '/ready')).status).toBe(200);
    expect((await fetch(adminBase + '/admin/status', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await fetch(base + '/v1/identity', { headers: { authorization: `Bearer ${adminToken}` } })).status).toBe(401);
    const client = new MemoryClient({ baseUrl: base, token }); expect(await client.identity()).toMatchObject({ agent_id: 'a' });
    await client.write({ operation: 'create', content: 'Orchard backups use Glacier.', tags: ['orchard'] });
    expect((await client.search({ query: 'orchard', min_score: 0 })).recall_recorded).toBe(false);
    await vi.waitFor(async () => { expect((await command('status')).index.recall_pending).toBe(0); }, { timeout: 5000 });
    const source = join(root, 'MEMORY.md'); await writeFile(source, '- Owner-curated orchard preference.\n');
    expect(await command('import', '--agent', 'a', '--source', source, '--trust-owner')).toMatchObject({ state: 'succeeded', result: { imported: 1 } });
    expect((await client.context()).text).toContain('Owner-curated');
    expect(await command('get', '--agent', 'a', '--path', 'MEMORY.md')).toMatchObject({ content: '- Owner-curated orchard preference.\n' });
    expect(await command('reindex')).toMatchObject({ state: 'succeeded' });
    expect(await command('snapshot')).toMatchObject({ state: 'succeeded' });
    expect(await command('status')).toMatchObject({ ready: true, snapshots: { mode: 'local-history-only' } });
    expect(await readdir(join(root, 'cache', 'dream-scratch'))).toEqual([]);
    child.kill('SIGTERM'); expect((await exited)[0]).toBe(0);
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } await rm(root, { recursive: true, force: true }); }
}, 30000);
