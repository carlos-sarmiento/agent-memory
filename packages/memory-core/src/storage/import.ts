import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryError } from '../errors.js';
import { canonicalArtifactProvenanceChange } from '../dreaming/canonical-provenance.js';
import { NoteRepository, curatedEntries, type NoteMetadata } from './notes.js';
import { agentIdSchema, parseMarkdown, renderMarkdown, normalizeTags, encodeRecord, sha256 } from './markdown.js';
import { safePath, validateRelativePath } from './paths.js';

/** Operator-only copy admission. Caller-supplied provenance is never imported. */
export async function importMarkdown(notes: NoteRepository, agent: string, source: string, trustOwner = false) {
  agentIdSchema.parse(agent);
  if (!isAbsolute(source)) throw new MemoryError('validation', 'Import source must be absolute');
  // Validate every ancestor, including links above the selected source directory.
  const components = source.split('/').filter(Boolean); let current = '/';
  for (const component of components) { current = join(current, component); if ((await lstat(current)).isSymbolicLink()) throw new MemoryError('forbidden', 'Import source cannot contain symlinks'); }
  const selected: Array<{ source: string; path: string }> = [];
  const select = (source: string, name: string) => {
    if (!name.endsWith('.md') || name.startsWith('.')) return;
    const path = name === 'MEMORY.md' ? name : `memory/${name}`;
    validateRelativePath(path); selected.push({ source, path });
  };
  const info = await lstat(source);
  if (info.isFile()) select(source, basename(source));
  else if (info.isDirectory()) {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) throw new MemoryError('forbidden', 'Import source cannot contain symlinks');
      if (entry.isFile()) select(join(source, entry.name), entry.name);
      else if (entry.name === 'memory' && entry.isDirectory()) for (const note of await readdir(join(source, 'memory'), { withFileTypes: true })) {
        if (note.name.startsWith('.')) continue;
        if (note.isSymbolicLink()) throw new MemoryError('forbidden', 'Import source cannot contain symlinks');
        if (note.isFile()) select(join(source, 'memory', note.name), note.name);
      }
    }
  } else throw new MemoryError('validation', 'Import source must be a file or directory');
  if (!selected.length) throw new MemoryError('validation', 'Import source contains no ordinary Markdown');
  const inputs: Array<{ path: string; body: string; tags: string[] }> = [];
  for (const entry of selected) {
    const path = await safePath('/', entry.source.slice(1));
    const info = await lstat(path); if (info.size > 1048576) throw new MemoryError('too_large', 'Import file exceeds 1 MiB');
    const content = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
    const parts = parseMarkdown(content);
    const metadata = parts.metadata as { tags?: unknown } | null | undefined;
    inputs.push({ path: entry.path, body: parts.body, tags: normalizeTags(metadata?.tags ?? []) });
  }
  return notes.store.mutate(snapshot => {
    const changes = new Map<string, string | null>(); const now = new Date(); let imported = 0;
    const destinations = new Set<string>();
    for (const input of inputs) {
      if (destinations.has(input.path)) throw new MemoryError('conflict', 'Import contains duplicate destinations'); destinations.add(input.path);
      const fullPath = `agents/${agent}/${input.path}`;
      if (snapshot.has(fullPath)) {
        const existing = notes.read(agent, input.path, snapshot);
        if (existing.body !== input.body || JSON.stringify(existing.metadata.tags) !== JSON.stringify(input.tags)) throw new MemoryError('conflict', 'Import destination has different content');
        continue;
      }
      if (/^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(input.path) && input.tags.length) throw new MemoryError('validation', 'Tagged imports require a separate named note');
      const metadata: NoteMetadata = { schema_version: 1, id: randomUUID(), agent_id: agent, tags: input.tags, created_at: now.toISOString(), updated_at: now.toISOString(), provenance: { originClass: trustOwner ? 'owner' : 'untrusted', sessionKind: trustOwner ? 'interactive' : 'unknown', observedAt: now.getTime() } };
      const content = input.path === 'MEMORY.md' ? input.body : renderMarkdown(metadata, input.body);
      if (Buffer.byteLength(content) > 1048576) throw new MemoryError('too_large', 'Canonical import exceeds 1 MiB');
      changes.set(fullPath, content);
      if (input.path === 'MEMORY.md') changes.set(`agents/${agent}/.state/artifacts/${sha256(input.path)}.md`, encodeRecord(agent, 'artifact', input.path, { ...metadata, entries: curatedEntries(input.body).map(entry => ({ key: entry.key, text_hash: entry.text_hash, tags: input.tags, provenance: metadata.provenance, sources: [] })) }));
      const provenance = canonicalArtifactProvenanceChange({ agent, path: input.path, before: '', after: input.path === 'MEMORY.md' ? content : parseMarkdown(content).parserView, provenance: metadata.provenance, snapshot });
      if (provenance) changes.set(...provenance); imported++;
    }
    return { changes, result: { agent_id: agent, imported, unchanged: inputs.length - imported } };
  });
}
