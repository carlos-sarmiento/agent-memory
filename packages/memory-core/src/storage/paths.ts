import { lstat, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { syncDirectory } from './atomic.js';
import { MemoryError } from '../errors.js';

export function validateRelativePath(value: string): string {
  if (!value || value.startsWith('/') || value.includes('\\') || value.includes('\0') || value.split('/').some(part => !part || part === '.' || part === '..')) throw new MemoryError('forbidden', 'Invalid relative memory path');
  return value;
}
export function canonicalTarget(value: string): string {
  validateRelativePath(value);
  if (value !== '.gitignore' && !value.startsWith('agents/') && !value.startsWith('.state/admin-jobs/')) throw new MemoryError('forbidden', 'Path is not a canonical memory target');
  if (value !== '.gitignore' && !value.endsWith('.md')) throw new MemoryError('forbidden', 'Canonical memory targets must be Markdown');
  return value;
}
/** Reject links in every component, including the final component. */
export async function safePath(root: string, relative: string, createParents = false): Promise<string> {
  validateRelativePath(relative);
  const parts = relative.split('/'); let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || (i < parts.length - 1 ? !info.isDirectory() : !info.isFile())) throw new MemoryError('forbidden', 'Memory paths must contain only regular files and directories');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (i < parts.length - 1 && createParents) { await mkdir(current); await syncDirectory(dirname(current)); }
    }
  }
  return current;
}
