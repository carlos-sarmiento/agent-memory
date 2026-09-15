import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const legacy = [
  ['.state', 'sessions'],
  ['.state', 'records', 'session-export-cursor'],
  ['memory', '.dreams', 'session-corpus'],
] as const;

export function isLegacyConversationPath(path: string) {
  const parts = path.split('/');
  if (parts[0] !== 'agents' || parts.length < 3) return false;
  return legacy.some(prefix => prefix.every((part, index) => parts[index + 2] === part));
}

/** Idempotently remove legacy conversation mirrors before opening the store. */
export async function purgeConversationStorage(root: string, agents: readonly string[]) {
  const discovered = await readdir(join(root, 'agents'), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const names = new Set([...agents, ...discovered.filter(entry => entry.isDirectory()).map(entry => entry.name)]);
  for (const agent of names) {
    const agentRoot = join(root, 'agents', agent);
    try {
      const info = await lstat(agentRoot);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Agent storage path is not a directory: ${agentRoot}`);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; else throw error; }
    for (const parts of legacy) {
      const path = join(root, 'agents', agent, ...parts);
      try {
        const info = await lstat(path);
        if (info.isSymbolicLink()) await rm(path);
        else if (info.isDirectory()) await rm(path, { recursive: true, force: true });
        else throw new Error(`Legacy conversation path is not a directory: ${path}`);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}
