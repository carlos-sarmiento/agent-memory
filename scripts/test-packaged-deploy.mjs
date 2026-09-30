#!/usr/bin/env node
/**
 * Packaged-deploy import regression.
 *
 * Reproduces the production failure mode where compiled server code imported
 * memory-core through sibling repository dist paths ('../../memory-core/dist/...').
 * Those paths resolve in the monorepo checkout but escape the deployed package
 * root, crashing the container with ERR_MODULE_NOT_FOUND at startup.
 *
 * This script rebuilds the workspace, deploys @oripoto/memory-server with the
 * same 'pnpm deploy --prod --legacy' the Dockerfile uses into an isolated
 * temporary directory OUTSIDE the repository sibling layout, then loads the
 * compiled package entry (dist/index.js) with Node. Any sibling-dist import
 * makes the load fail, so a green run proves every compiled import resolves
 * through package exports.
 *
 * Usage: node scripts/test-packaged-deploy.mjs
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'memory-packaged-deploy-'));
const outDir = join(work, 'out');
const isolatedRepo = join(work, 'source');
// Legacy production deploy may prune workspace dependencies: never run it in
// the caller's checkout. Copy only source and build a disposable workspace.

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, CI: 'true' } });
}

try {
  cpSync(repoRoot, isolatedRepo, {
    recursive: true,
    filter: path => !/(^|[/\\])(node_modules|\.git|dist)([/\\]|$)|\.tsbuildinfo$/.test(relative(repoRoot, path)),
  });
  run('pnpm', ['install', '--frozen-lockfile', '--prod=false'], isolatedRepo);
  run('pnpm', ['exec', 'tsc', '--build', '--force'], isolatedRepo);
  run(
    'pnpm',
    ['--filter', '@oripoto/memory-server', 'deploy', '--prod', '--legacy', outDir],
    isolatedRepo,
  );
  // Load the compiled module graph from a cwd outside the repository, exactly
  // like the production container loading /app/dist/index.js.
  const entry = join(outDir, 'dist', 'index.js');
  const program =
    'await import(' + JSON.stringify(entry) + ')' +
    '.then(() => { console.log("packaged import OK"); });';
  run(process.execPath, ['--input-type=module', '-e', program], work);
} finally {
  rmSync(work, { recursive: true, force: true });
}
