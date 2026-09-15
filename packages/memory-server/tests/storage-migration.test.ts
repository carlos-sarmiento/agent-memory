import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { purgeConversationStorage } from '../src/storage-migration.js';

it('removes only legacy conversation mirrors and ephemeral corpus', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-conversation-purge-'));
  try {
    const paths = ['.state/sessions/a/0.md', '.state/records/session-export-cursor/a.md', 'memory/.dreams/session-corpus/2026-09-14.md', 'MEMORY.md'];
    for (const path of paths) { await mkdir(join(root, 'agents/nova', path, '..'), { recursive: true }); await writeFile(join(root, 'agents/nova', path), path); }
    await mkdir(join(root, 'agents/retired/.state/sessions/a'), { recursive: true });
    await writeFile(join(root, 'agents/retired/.state/sessions/a/0.md'), 'retired transcript');
    await purgeConversationStorage(root, ['nova']);
    await expect(readFile(join(root, 'agents/nova/MEMORY.md'), 'utf8')).resolves.toBe('MEMORY.md');
    for (const path of paths.slice(0, 3)) await expect(readFile(join(root, 'agents/nova', path), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(root, 'agents/retired/.state/sessions/a/0.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
