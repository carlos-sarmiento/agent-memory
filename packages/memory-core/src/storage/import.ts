import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryError } from '../errors.js';
import { canonicalArtifactProvenanceChange } from '../dreaming/canonical-provenance.js';
import type { Snapshot } from './store.js';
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
  return admitMarkdown(notes, agent, inputs, trustOwner);
}

type ImportInput = { sourcePath?: string; path: string; body: string; tags: string[] };
export interface OpenClawImportOptions { apply?: boolean; preserveConflicts?: boolean; expectedManifest?: string }

function admitMarkdown(notes: NoteRepository, agent: string, inputs: ImportInput[], trustOwner: boolean, options?: OpenClawImportOptions) {
  const manifest = sha256(JSON.stringify({ agent, inputs, preserveConflicts: options?.preserveConflicts ?? false }));
  if (options?.expectedManifest && options.expectedManifest !== manifest) throw new MemoryError('conflict', 'Import source changed since preview');
  const build = (snapshot: Snapshot) => {

    const changes = new Map<string, string | null>(); const now = new Date(); let imported = 0;
    const destinations = new Set<string>();
    const files: Array<{ source_path: string; path: string; action: 'import' | 'unchanged' | 'preserve' | 'conflict' }> = [];
    let conflicts = 0;

    for (const original of inputs) {
      let input = original;
      if (destinations.has(input.path)) throw new MemoryError('conflict', 'Import contains duplicate destinations'); destinations.add(input.path);
      let fullPath = `agents/${agent}/${input.path}`;
      let action: 'import' | 'preserve' = 'import';
      if (snapshot.has(fullPath)) {
        const existing = notes.read(agent, input.path, snapshot);
        if (existing.body === input.body && JSON.stringify(existing.metadata.tags) === JSON.stringify(input.tags)) {
          files.push({ source_path: original.sourcePath ?? original.path, path: input.path, action: 'unchanged' }); continue;
        }
        if (!options) throw new MemoryError('conflict', 'Import destination has different content');
        if (!options.preserveConflicts) {
          conflicts++; files.push({ source_path: original.sourcePath ?? original.path, path: input.path, action: 'conflict' }); continue;
        }
        input = { ...input, path: `memory/openclaw-import-${sha256(JSON.stringify(original))}.md` };
        fullPath = `agents/${agent}/${input.path}`; action = 'preserve';
        if (snapshot.has(fullPath)) {
          const archive = notes.read(agent, input.path, snapshot);
          if (archive.body !== input.body || JSON.stringify(archive.metadata.tags) !== JSON.stringify(input.tags)) throw new MemoryError('conflict', 'Preserved import destination has different content');
          files.push({ source_path: original.sourcePath ?? original.path, path: input.path, action: 'unchanged' }); continue;
        }
      }
      files.push({ source_path: original.sourcePath ?? original.path, path: input.path, action });
      if (/^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(input.path) && input.tags.length) throw new MemoryError('validation', 'Tagged imports require a separate named note');
      const metadata: NoteMetadata = { schema_version: 1, id: randomUUID(), agent_id: agent, tags: input.tags, created_at: now.toISOString(), updated_at: now.toISOString(), provenance: { originClass: trustOwner ? 'owner' : 'untrusted', sessionKind: trustOwner ? 'interactive' : 'unknown', observedAt: now.getTime() } };
      const content = input.path === 'MEMORY.md' ? input.body : renderMarkdown(metadata, input.body);
      if (Buffer.byteLength(content) > 1048576) throw new MemoryError('too_large', 'Canonical import exceeds 1 MiB');
      if (changes.has(fullPath)) throw new MemoryError('conflict', 'Import contains colliding destinations');
      changes.set(fullPath, content);
      if (input.path === 'MEMORY.md') changes.set(`agents/${agent}/.state/artifacts/${sha256(input.path)}.md`, encodeRecord(agent, 'artifact', input.path, { ...metadata, entries: curatedEntries(input.body).map(entry => ({ key: entry.key, text_hash: entry.text_hash, tags: input.tags, provenance: metadata.provenance, sources: [] })) }));
      const provenance = canonicalArtifactProvenanceChange({ agent, path: input.path, before: '', after: input.path === 'MEMORY.md' ? content : parseMarkdown(content).parserView, provenance: metadata.provenance, snapshot });
      if (provenance) changes.set(...provenance); imported++;
    }
    if (options?.apply && conflicts) throw new MemoryError('conflict', 'Import has conflicts; preview and resolve them or enable preserve_conflicts');
    return { changes, result: { agent_id: agent, imported, unchanged: inputs.length - imported - conflicts,
      ...(options ? { dry_run: !options.apply, manifest, conflicts, files } : {}) } };
  };
  if (options && !options.apply) {
    const result = build(notes.store.snapshot()).result;
    return Promise.resolve({ ...result, imported: 0, would_import: result.imported });
  }
  return notes.store.mutate(build);
}

/** Migrate only OpenClaw durable memory, never workspace policy or runtime state. */
export async function importOpenClaw(notes: NoteRepository, agent: string, source: string, options: OpenClawImportOptions = {}) {
  agentIdSchema.parse(agent);
  if (!isAbsolute(source)) throw new MemoryError('validation', 'OpenClaw workspace must be absolute');
  let current = '/';
  for (const part of source.split('/').filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new MemoryError('forbidden', 'Workspace path must contain only real directories');
  }
  const selected: string[] = [];
  const visit = async (relative: string) => {
    const path = join(source, relative);
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new MemoryError('forbidden', 'OpenClaw memory cannot contain symlinks');
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        if (!name.startsWith('.')) await visit(`${relative}/${name}`);
      }
    } else if (info.isFile() && relative.endsWith('.md')) {
      if (selected.length >= 10000) throw new MemoryError('too_large', 'Import exceeds 10000 files');
      selected.push(relative);
    }
  };
  for (const name of ['MEMORY.md', 'memory']) {
    try { await lstat(join(source, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (name === 'MEMORY.md' && !(await lstat(join(source, name))).isFile()) throw new MemoryError('validation', 'MEMORY.md must be a regular file');
    if (name === 'memory' && !(await lstat(join(source, name))).isDirectory()) throw new MemoryError('validation', 'memory must be a directory');
    await visit(name);
  }
  if (!selected.length) throw new MemoryError('validation', 'Workspace contains no OpenClaw memory Markdown');
  const inputs: ImportInput[] = []; let total = 0;
  for (const path of selected.sort()) {
    const full = await safePath(source, path);
    if ((await lstat(full)).size > 1048576) throw new MemoryError('too_large', 'Import file exceeds 1 MiB');
    const bytes = await readFile(full); total += bytes.length;
    if (bytes.length > 1048576 || total > 64 * 1048576) throw new MemoryError('too_large', 'Import exceeds file or 64 MiB total limit');
    const parsed = parseMarkdown(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const tags = normalizeTags((parsed.metadata as { tags?: unknown } | undefined)?.tags ?? []);
    // Ordinary server notes are flat. Preserve every nested source with a stable
    // path mapping; tagged daily files must also become ordinary named notes.
    const target = path.split('/').length > 2 || (/^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(path) && tags.length)
      ? `memory/openclaw-path-${sha256(path)}.md` : path;
    inputs.push({ sourcePath: path, path: target, body: parsed.body, tags });
  }
  return admitMarkdown(notes, agent, inputs, false, options);
}
