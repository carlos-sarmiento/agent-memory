#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.js';
import { startService } from './service.js';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: { config: { type: 'string' }, agent: { type: 'string' }, path: { type: 'string' }, source: { type: 'string' }, 'trust-owner': { type: 'boolean', default: false }, apply: { type: 'boolean', default: false }, 'preserve-conflicts': { type: 'boolean', default: false }, 'expected-manifest': { type: 'string' } } });
  const command = positionals[0] ?? 'serve';
  if (positionals.length > 1 || !values.config) throw new Error('Usage: memory-service [serve|status|reindex|dream|snapshot|get|import|migrate-openclaw] --config PATH');
  const allowed: Record<string, string[]> = { serve: [], status: [], reindex: [], snapshot: [], dream: ['agent'], get: ['agent', 'path'], import: ['agent', 'source', 'trust-owner'], 'migrate-openclaw': ['agent', 'source', 'apply', 'preserve-conflicts', 'expected-manifest'] };
  if (!allowed[command]) throw new Error('Unknown memory-service command');
  for (const [key, value] of Object.entries(values)) if (key !== 'config' && value !== false && !allowed[command]!.includes(key)) throw new Error(`Option --${key} is not valid for ${command}`);
  for (const key of allowed[command]!) if (!['trust-owner', 'apply', 'preserve-conflicts', 'expected-manifest'].includes(key) && !values[key as keyof typeof values]) throw new Error(`Command requires --${key}`);
  const loaded = await loadConfig(values.config);
  if (command === 'serve') {
    const service = await startService(loaded);
    process.stdout.write(JSON.stringify({ event: 'memory-service.ready', public_address: service.http.address(), admin_address: service.admin.address() }) + '\n');
    const stop = () => { void service.close().catch(() => { process.stderr.write('Memory service shutdown failed\n'); process.exitCode = 1; }); };
    process.once('SIGTERM', stop); process.once('SIGINT', stop); return;
  }
  const base = `http://${loaded.config.admin.host}:${loaded.config.admin.port}`;
  const call = async (path: string, body?: unknown): Promise<any> => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${loaded.adminToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Admin command returned HTTP ${response.status}`); }
    const reader = response.body?.getReader(); if (!reader) throw new Error('Empty admin response');
    const chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; size += chunk.value.length; if (size > 2 * 1024 * 1024) throw new Error('Admin response exceeds 2 MiB'); chunks.push(chunk.value); } } finally { await reader.cancel(); }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  };
  const body = command === 'status' ? undefined : command === 'dream' ? { agent: values.agent } : command === 'get' ? { agent: values.agent, path: values.path } : command === 'migrate-openclaw' ? { agent: values.agent, source: values.source, apply: values.apply, preserve_conflicts: values['preserve-conflicts'], expected_manifest: values['expected-manifest'] } : command === 'import' ? { agent: values.agent, source: values.source, trust_owner: values['trust-owner'] } : {};
  let result = await call(`/admin/${command}`, body);
  if (result.job_id) {
    const deadline = Date.now() + 360000;
    for (;;) {
      result = await call(`/admin/jobs/${result.job_id ?? result.id}`);
      if (result.state === 'failed') throw new Error(`Admin job ${result.id} failed: ${result.error ?? 'unknown error'}`);
      if (result.state === 'succeeded') break;
      if (Date.now() >= deadline) throw new Error(`Admin job ${result.id} is still running; inspect status before retrying`);
      await delay(250);
    }
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
void main().catch(error => { process.stderr.write((error instanceof Error ? error.message : 'Memory command failed') + '\n'); process.exitCode = 1; });
