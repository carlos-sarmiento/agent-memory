import { canonicalArtifactProvenanceChange,effectiveArtifactProvenance,canonicalArtifactProvenanceDeletion } from '../dreaming/canonical-provenance.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MemoryError } from '../errors.js';
import { splitCuratedMarkdownEntries } from '../upstream/host/chunking.js';
import { MarkdownStore, type Snapshot } from './store.js';
import { agentIdSchema, provenanceSchema, normalizeTags, sha256, parseMarkdown, renderMarkdown, encodeRecord, decodeRecord, type Provenance, type MarkdownParts, compareCodePoints } from './markdown.js';
import { validateRelativePath } from './paths.js';

const metadataSchema = z.strictObject({ schema_version: z.literal(1), id: z.string().uuid(), agent_id: agentIdSchema, tags: z.array(z.string()), created_at: z.string().datetime(), updated_at: z.string().datetime(), provenance: provenanceSchema });
const entrySchema = z.strictObject({ key: z.string(), text_hash: z.string(), tags: z.array(z.string()), provenance: provenanceSchema, sources: z.array(z.string()).default([]) });
const artifactSchema = metadataSchema.extend({ entries: z.array(entrySchema).default([]), format: z.enum(['journal']).optional(), body_hash: z.string().optional() });
export type NoteMetadata = z.infer<typeof metadataSchema>;
export type EntryMetadata = z.infer<typeof entrySchema>;
/** Sidecar discriminator identifying the journal artifact format; body_hash pins the exact bytes the writer produced. */
export const JOURNAL_ARTIFACT_FORMAT = 'journal' as const;
export function journalArtifactPayload(metadata: NoteMetadata, entries: EntryMetadata[], body: string) {
  return { ...metadata, entries, format: JOURNAL_ARTIFACT_FORMAT, body_hash: sha256(body) };
}
export interface NoteDocument { agent: string; path: string; metadata: NoteMetadata; revision: string; content: string; body: string; parserView: string; entries: EntryMetadata[]; entryArtifact: boolean }
export interface NoteWrite { operation: 'create' | 'replace' | 'append'; path?: string; id?: string; content: string; tags?: string[]; expected_revision?: string }
export interface WriteContext { sessionKind?: Provenance['sessionKind']; now?: Date; timezone?: string; indexAfterCommit?:()=>Promise<boolean> }
const epoch = '1970-01-01T00:00:00.000Z';
const unknownOrigin: Provenance = { originClass: 'untrusted', sessionKind: 'unknown', observedAt: 0 };
const dateOnly = /^memory\/\d{4}-\d{2}-\d{2}\.md$/;
/** Canonical daily journal paths; date-suffixed legacy names stay ordinary notes. */
export function isDailyNotePath(path: string): boolean { return dateOnly.test(path); }
function validDailyDate(value: string): boolean {
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function isNote(path: string): boolean { return path === 'MEMORY.md' || /^memory\/[^/.][^/]*\.md$/.test(path); }
function canRead(path: string): boolean { return isNote(path) || path === 'DREAMS.md' || /^memory\/\.dreams\/session-corpus\/(?:[^/.][^/]*\/)*[^/.][^/]*\.md$/.test(path); }
function pathFor(agent: string, path: string): string { agentIdSchema.parse(agent); return `agents/${agent}/${validateRelativePath(path)}`; }
function sidecar(agent: string, path: string): string { return `agents/${agent}/.state/artifacts/${sha256(path)}.md`; }
function stableId(agent: string, path: string): string { const h = sha256(`${agent}\n${path}`); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; }
function bodyWithNewline(body: string): string { return body.length && !body.endsWith('\n') ? body + '\n' : body; }
function day(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const pick = (type: string) => parts.find(p => p.type === type)!.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}
function unionTags(values: string[]): string[] { return [...new Set(values)].sort(compareCodePoints); }
function legacyMetadata(agent: string, path: string): NoteMetadata { return { schema_version: 1, id: stableId(agent, path), agent_id: agent, tags: [], created_at: epoch, updated_at: epoch, provenance: unknownOrigin }; }
/** Same conservative origin ordering as the upstream recall merger. */
function combineOrigin(a: Provenance, b: Provenance): Provenance {
  const priority = ['owner', 'agent', 'system', 'untrusted'] as const;
  return { originClass: priority.findLast(value => value === a.originClass || value === b.originClass)!, sessionKind: a.sessionKind === b.sessionKind ? a.sessionKind : 'unknown', observedAt: Math.max(a.observedAt, b.observedAt) };
}
export function curatedEntries(body: string): Array<{ key: string; text: string; text_hash: string; startLine: number; endLine: number }> {
  const occurrences = new Map<string, number>();
  const lines = body.split('\n'); const markers = new Map<number, string>(); let pending: string | undefined;
  for (const [index, line] of lines.entries()) {
    const marker = /^\s*<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->\s*$/i.exec(line);
    if (marker) { pending = marker[1]!.trim(); continue; }
    if (pending && line.trim() && !/^\s*(?:#{1,6}\s|<!--)/.test(line)) { markers.set(index + 1, pending); pending = undefined; }
  }
  return splitCuratedMarkdownEntries(body).map(entry => {
    // Upstream markers precede their entry and can be the preceding chunk's
    // trailing line. Associate by the following content line, never by presence
    // anywhere in the previous chunk.
    const text = entry.text.replace(/^\s*<!--\s*openclaw-memory-promotion:[^\n]*?-->[ \t]*$/gim, '').trim();
    const occurrence = occurrences.get(text) ?? 0; occurrences.set(text, occurrence + 1);
    const promotionKey = markers.get(entry.startLine);
    return { key: promotionKey ?? sha256(JSON.stringify([text, occurrence])), text, text_hash: sha256(text), startLine: entry.startLine, endLine: entry.endLine };
  }).filter(entry => entry.text.split('\n').some(line => line.trim() && !/^\s*(?:#{1,6}\s|<!--)/.test(line)));
}

/** A daily journal entry is one blank-separated block; journal content is stored verbatim and promotion markers carry no meaning. */
export interface DailyEntry { key: string; text: string; text_hash: string; startLine: number; endLine: number }
export function dailyEntries(body: string): DailyEntry[] {
 const occurrences = new Map<string, number>();
 const lines = body.split('\n'); const entries: DailyEntry[] = []; let start = -1;
 const flush = (endExclusive: number) => {
  if (start < 0) return;
  const text = lines.slice(start, endExclusive).join('\n').trim();
  const occurrence = occurrences.get(text) ?? 0; occurrences.set(text, occurrence + 1);
  entries.push({ key: sha256(JSON.stringify([text, occurrence])), text, text_hash: sha256(text), startLine: start + 1, endLine: endExclusive });
  start = -1;
 };
 for (let index = 0; index < lines.length; index++) { if (lines[index]!.trim() === '') flush(index); else if (start < 0) start = index; }
 flush(lines.length);
 return entries;
}
/** MEMORY.md uses the curated-entry parser, daily journals the blank-block parser; generated corpus lines carry independent source provenance. */
export function artifactEntries(path:string,body:string){
 if(isDailyNotePath(path))return dailyEntries(body);
 if(!path.startsWith('memory/.dreams/session-corpus/'))return curatedEntries(body);
 const occurrences=new Map<string,number>();
 return body.split('\n').flatMap((line,index)=>{const text=line.trim();if(!text)return[];const occurrence=occurrences.get(text)??0;occurrences.set(text,occurrence+1);return[{key:sha256(JSON.stringify([text,occurrence])),text,text_hash:sha256(text),startLine:index+1,endLine:index+1}];});
}

export class NoteRepository {
  constructor(readonly store: MarkdownStore) {}
  read(agent: string, path: string, snapshot: Snapshot = this.store.snapshot()): NoteDocument {
    if (!canRead(path)) throw new MemoryError('forbidden', 'Path is not a readable memory artifact');
    const content = snapshot.get(pathFor(agent, path));
    if (content === undefined) throw new MemoryError('not_found', 'Memory file does not exist');
    let metadata: NoteMetadata; let entries: EntryMetadata[] = []; let metadataBytes: string | undefined;
    // Journal format detection runs before frontmatter parsing so verbatim caller bytes that
    // look like frontmatter (closed, unclosed, or metadata-shaped) stay journal body text.
    // The sidecar format marker is authoritative; its body hash pin separates exact
    // writer-produced bytes from external replacement, and a stale sidecar over a genuine
    // frontmatter file keeps reading as a legacy ordinary note. Older unmarked journals
    // (and tampered marked ones without a frontmatter block) stay journals.
    const closedFrontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
    let parts: MarkdownParts;
    const sidecarPeek = dateOnly.test(path) ? snapshot.get(sidecar(agent, path)) : undefined;
    if (sidecarPeek) {
      let pinned = false;
      try { const value = decodeRecord(sidecarPeek).value as { format?: unknown; body_hash?: unknown }; pinned = value.format === JOURNAL_ARTIFACT_FORMAT && value.body_hash === sha256(content); }
      catch { /* malformed sidecar: the artifact branch below reports it */ }
      if (pinned || !closedFrontmatter.test(content)) parts = { metadata: undefined, body: content, parserView: content, prefixLines: 0 };
      else parts = parseMarkdown(content);
    } else parts = parseMarkdown(content);
    const dailyJournal = dateOnly.test(path) && parts.metadata === undefined && sidecarPeek !== undefined;
    const plainArtifact = path === 'MEMORY.md' || path === 'DREAMS.md' || path.startsWith('memory/.dreams/') || dailyJournal;
    if (plainArtifact) {
      metadataBytes = snapshot.get(sidecar(agent, path));
      if (metadataBytes) {
        const record = decodeRecord(metadataBytes);
        if (record.agent !== agent || record.key !== path || record.namespace !== 'artifact') throw new MemoryError('storage', 'Artifact metadata identity mismatch');
        const parsed = artifactSchema.safeParse(record.value);
        if (!parsed.success) throw new MemoryError('storage', 'Invalid artifact metadata');
        const { entries: parsedEntries, format: _format, body_hash: _pin, ...artifactMetadata } = parsed.data;
        metadata = artifactMetadata; entries = parsedEntries;
      } else metadata = legacyMetadata(agent, path);
    } else if (parts.metadata === undefined) metadata = legacyMetadata(agent, path);
    else {
      const parsed = metadataSchema.safeParse(parts.metadata);
      if (!parsed.success) throw new MemoryError('storage', 'Invalid note metadata');
      metadata = parsed.data;
      // Stored note tags must remain canonical; malformed edits are not silently repaired.
      if (JSON.stringify(normalizeTags(metadata.tags)) !== JSON.stringify(metadata.tags)) throw new MemoryError('storage', 'Note tags are not normalized');
    }
    if (metadata.agent_id !== agent) throw new MemoryError('storage', 'Note agent attribution does not match its namespace');
    metadata={...metadata,provenance:effectiveArtifactProvenance({agent,path,parserView:plainArtifact?content:parts.parserView,provenance:metadata.provenance,snapshot})};
    const contentHash = sha256(content);
    return { agent, path, metadata, content, body: plainArtifact ? content : parts.body, parserView: plainArtifact ? content : parts.parserView,
      revision: metadataBytes === undefined ? contentHash : sha256(JSON.stringify([contentHash, sha256(metadataBytes)])), entries, entryArtifact: plainArtifact };
  }
  list(agent: string, snapshot: Snapshot = this.store.snapshot()): { documents: NoteDocument[]; diagnostics: Array<{ path: string; message: string }> } {
    agentIdSchema.parse(agent);
    const prefix = `agents/${agent}/`; const documents: NoteDocument[] = []; const diagnostics: Array<{ path: string; message: string }> = [];
    for (const fullPath of [...snapshot.keys()].sort(compareCodePoints)) {
      if (!fullPath.startsWith(prefix)) continue;
      const path = fullPath.slice(prefix.length); if (!canRead(path) || path === 'DREAMS.md') continue;
      try { documents.push(this.read(agent, path, snapshot)); } catch (error) { diagnostics.push({ path, message: (error as Error).message }); }
    }
    const ids = new Map<string, string[]>();
    for (const doc of documents) ids.set(doc.metadata.id, [...(ids.get(doc.metadata.id) ?? []), doc.path]);
    const duplicated = new Set([...ids.values()].filter(paths => paths.length > 1).flat());
    for (const path of duplicated) diagnostics.push({ path, message: 'Duplicate artifact ID' });
    return { documents: documents.filter(doc => !duplicated.has(doc.path)), diagnostics };
  }
  async write(agent: string, request: NoteWrite, requestId: string, context: WriteContext = {}) {
    agentIdSchema.parse(agent);
    if (!requestId) throw new MemoryError('validation', 'An idempotency key is required');
    if (!['create', 'replace', 'append'].includes(request.operation)) throw new MemoryError('validation', 'Invalid write operation');
    if (typeof request.content !== 'string' || !request.content.isWellFormed()) throw new MemoryError('validation', 'Content must be valid UTF-8');
    if (Buffer.byteLength(request.content) > 262144) throw new MemoryError('too_large', 'Write content exceeds 256 KiB');
    if (request.operation !== 'replace' && !request.content) throw new MemoryError('validation', 'Create and append require content');
    if (request.path && request.id) throw new MemoryError('validation', 'Specify path or id, not both');
    if (request.operation === 'create' && (request.id || request.expected_revision)) throw new MemoryError('validation', 'Create does not accept a revision or ID');
    const tags = request.tags === undefined ? undefined : normalizeTags(request.tags);
    return this.store.idempotent(agent, requestId, { route: 'write', request }, snapshot => {
      const now = context.now ?? new Date(); const timestamp = now.toISOString();
      // A pathless create is a service-chosen daily journal entry, never a caller target.
      const autoDaily = request.operation === 'create' && request.path === undefined && request.id === undefined;
      let path = request.path;
      if (request.id) path = this.list(agent, snapshot).documents.find(doc => doc.metadata.id === request.id)?.path;
      if (request.id && !path) throw new MemoryError('not_found', 'Memory ID does not exist in this agent namespace');
      if (autoDaily) path = `memory/${day(now, context.timezone ?? 'America/Chicago')}.md`;
      if (!path) throw new MemoryError('validation', 'Update requires a path or ID');
      validateRelativePath(path);
      if (!isNote(path)) throw new MemoryError('forbidden', 'Only ordinary notes and MEMORY.md are writable');
      if (dateOnly.test(path) && !validDailyDate(path.slice(7, -3))) throw new MemoryError('validation', 'Invalid daily note date');
      if (dateOnly.test(path) && !autoDaily && tags?.length) throw new MemoryError('validation', 'Daily notes cannot have tags; create a separate tagged note');
      if (request.operation === 'create' && request.path !== undefined && path !== 'MEMORY.md' && !dateOnly.test(path)) throw new MemoryError('validation', 'Explicit create paths must be MEMORY.md or a canonical daily note');
      const fullPath = pathFor(agent, path); const exists = snapshot.has(fullPath);
      if (exists && request.operation === 'create' && !autoDaily) throw new MemoryError('conflict', 'Memory file already exists');
      if (!exists && request.operation !== 'create') throw new MemoryError('not_found', 'Memory file does not exist');
      const previous = exists ? this.read(agent, path, snapshot) : undefined;
      if (request.operation !== 'create' && (!request.expected_revision || request.expected_revision !== previous?.revision)) throw new MemoryError('conflict', 'Memory revision changed; read the current file before updating');
      const incoming: Provenance = { originClass: 'agent', sessionKind: context.sessionKind ?? 'unknown', observedAt: now.getTime() };
      // An auto-daily create against an existing file is an entry append serialized by the store barrier.
      const appending = request.operation === 'append' || (autoDaily && previous !== undefined);
      const origin = previous && appending ? combineOrigin(previous.metadata.provenance, incoming) : incoming;
      // Auto-daily writes and any write to an existing journal (append or replace) use the
      // sidecar format; explicit writes to a legacy frontmatter daily note keep the bridge format.
      const journal = dateOnly.test(path) && (autoDaily || previous?.entryArtifact === true);
      const artifactFormat = path === 'MEMORY.md' || journal;
      // Journal appends blank-separate entries: the blank line is the journal entry delimiter.
      const body = appending ? bodyWithNewline(previous!.body) + (journal && previous!.body.length && !previous!.body.endsWith('\n\n') ? '\n' : '') + bodyWithNewline(request.content) : bodyWithNewline(request.content);
      const metadata: NoteMetadata = { schema_version: 1, id: previous?.metadata.id ?? randomUUID(), agent_id: agent, tags: tags ?? previous?.metadata.tags ?? [], created_at: previous?.metadata.created_at ?? timestamp, updated_at: timestamp, provenance: origin };
      const changes = new Map<string, string | null>();
      if (artifactFormat) {
        const oldEntries = new Map(previous?.entries.map(entry => [entry.key, entry]) ?? []);
        // An entry survives only when its exact occurrence key persists; a repeated text's new
        // occurrence is a new fact with incoming authorship, while rewritten text falls back to
        // quarantine-adjusted file provenance instead of being laundered into agent trust.
        const oldParsed = new Set(artifactEntries(path, previous?.body ?? '').map(entry => entry.key));
        const entries = artifactEntries(path, body).map(entry => {
          const old = oldEntries.get(entry.key);
          const unchanged = appending && oldParsed.has(entry.key);
          return { key: entry.key, text_hash: entry.text_hash, tags: unchanged ? old?.tags ?? previous?.metadata.tags ?? [] : tags ?? old?.tags ?? [], provenance: unchanged ? old?.provenance ?? previous?.metadata.provenance ?? unknownOrigin : incoming, sources: old?.sources ?? [] };
        });
        metadata.tags = unionTags(entries.flatMap(entry => entry.tags));
        changes.set(fullPath, body);
        changes.set(sidecar(agent, path), encodeRecord(agent, 'artifact', path, journal ? journalArtifactPayload(metadata, entries, body) : { ...metadata, entries }));
      } else changes.set(fullPath, renderMarkdown(metadata, body));
      const nextContent=changes.get(fullPath)!;
      const artifactChange=canonicalArtifactProvenanceChange({agent,path,before:previous?.parserView??'',after:artifactFormat?nextContent:parseMarkdown(nextContent).parserView,provenance:origin,snapshot});
      if(artifactChange)changes.set(...artifactChange);
      if (Buffer.byteLength(changes.get(fullPath)!) > 1048576) throw new MemoryError('too_large', 'Resulting note exceeds 1 MiB');
      const next = new Map(snapshot); for (const [key, content] of changes) { if (content === null) next.delete(key); else next.set(key, content); }
      const saved = this.read(agent, path, next);
      return { changes, result: { agent_id: agent, path, id: saved.metadata.id, revision: saved.revision, indexing: 'pending' as 'pending'|'ready' } };
    }, async result=>({...result,indexing:await context.indexAfterCommit?.()?'ready' as const:'pending' as const}));
  }
  get(agent: string, path: string, options: { from?: number; lines?: number; revision?: string } = {}) {
    const doc = this.read(agent, path);
    if (options.revision !== undefined && options.revision !== doc.revision) throw new MemoryError('conflict', 'Memory revision changed');
    const start = options.from ?? 1; const count = options.lines ?? 100;
    if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1 || count > 500) throw new MemoryError('validation', 'Invalid line range');
    const lines = doc.content.split('\n'); let output = ''; let taken = 0; let truncated = false;
    for (const line of lines.slice(start - 1, start - 1 + count)) {
      const next = (taken ? '\n' : '') + line;
      if (Array.from(output + next).length > 16384) {
        if (!taken) { output = Array.from(line).slice(0, 16384).join(''); taken++; truncated = true; }
        break;
      }
      output += next; taken++;
    }
    const result = { agent_id: agent, path, id: doc.metadata.id, revision: doc.revision, text: output, from: start, next_from: start - 1 + taken < lines.length ? start + taken : null, line_truncated: truncated, tags: doc.metadata.tags };
    // JSON escaping can exceed the envelope bound even below the code-point cap.
    if (Buffer.byteLength(JSON.stringify(result)) > 98304) {
      const points = Array.from(result.text); let low = 0; let high = points.length;
      while (low < high) { const mid = Math.ceil((low + high) / 2); if (Buffer.byteLength(JSON.stringify({ ...result, text: points.slice(0, mid).join('') })) <= 98304) low = mid; else high = mid - 1; }
      const clipped = points.slice(0, low).join(''); const lastBreak = clipped.lastIndexOf('\n');
      if (lastBreak >= 0) { result.text = clipped.slice(0, lastBreak); result.next_from = start + result.text.split('\n').length; }
      else { result.text = clipped; result.line_truncated = true; result.next_from = start < lines.length ? start + 1 : null; }
    }
    return result;
  }
  async delete(agent: string, path: string, expectedRevision: string, requestId: string) {
    agentIdSchema.parse(agent); validateRelativePath(path);
    if (path === 'MEMORY.md' || !isNote(path)) throw new MemoryError('forbidden', 'Delete is limited to ordinary notes; replace curated memory to revise it');
    return this.store.idempotent(agent, requestId, { route: 'delete', path, expectedRevision }, snapshot => {
      const doc = this.read(agent, path, snapshot);
      if (doc.revision !== expectedRevision) throw new MemoryError('conflict', 'Memory revision changed');
      const curated = snapshot.get(pathFor(agent, 'MEMORY.md')) ?? '';
      const references = curatedEntries(curated).filter(entry => entry.text.includes(`Source: ${path}#L`)).map(entry => ({ path: 'MEMORY.md', entry_key: entry.key }));
      const changes = new Map<string, string | null>([[pathFor(agent, path), null], [sidecar(agent, path), null]]);
      const quarantineDeletion=canonicalArtifactProvenanceDeletion({agent,path,before:doc.parserView,snapshot});if(quarantineDeletion)changes.set(...quarantineDeletion);
      changes.set(`agents/${agent}/.state/records/note-tombstones/${sha256(path)}.md`, encodeRecord(agent, 'note-tombstones', path, { path, id: doc.metadata.id, revision: doc.revision, content_hash: sha256(doc.content), deleted_at: new Date().toISOString() }));
      return { changes, result: { deleted: path, dependent_references: references } };
    });
  }
}
