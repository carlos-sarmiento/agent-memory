import { MarkdownStore } from '../../src/storage/store.js';
const [root, boundary, index] = process.argv.slice(2);
if (!root || !boundary) throw new Error('Missing crash fixture arguments');
const store = await MarkdownStore.open(root, { lease: { stale: 2000, update: 1000 }, onBoundary: (at, i) => {
  if (at === boundary && i === Number(index)) process.kill(process.pid, 'SIGKILL');
} });
await store.idempotent('a', 'crash-write', { operation: 'append' }, () => ({ changes: new Map([
  ['agents/a/MEMORY.md', 'new curated memory\n'],
  ['agents/a/memory/2026-09-06.md', 'new daily memory\n'],
]), result: { saved: true } }));
await store.close();
