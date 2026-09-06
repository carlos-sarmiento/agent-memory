// Filesystem-only replacement for OpenClaw's database-owning test harness.
// Temporal-decay assertions are unchanged; they need only temporary workspaces.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
export function createMemoryCoreTestHarness() {
  const paths: string[] = [];
  afterAll(async () => { await Promise.all(paths.map(path => rm(path, { recursive: true, force: true }))); });
  return { async createTempWorkspace(prefix: string) { const path = await mkdtemp(join(tmpdir(), prefix)); paths.push(path); return path; } };
}
