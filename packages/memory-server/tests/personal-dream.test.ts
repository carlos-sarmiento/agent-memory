import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  DreamWorkspace,
  MarkdownStore,
  NoteRepository,
  artifactEntries,
  encodeRecord,
  parseMarkdown,
  renderMarkdown,
  sha256,
  withConsolidationSources,
  type NoteMetadata,
} from '@oripoto/memory-core';
import { readShortTermRecallEntries, recordShortTermRecalls } from '../../memory-core/dist/upstream/short-term-promotion-record.js';
import { rankShortTermPromotionCandidates } from '../../memory-core/dist/upstream/short-term-promotion.js';
import { applyShortTermPromotions } from '../../memory-core/dist/upstream/short-term-promotion-apply.js';
import { canonicalArtifactProvenanceChange } from '../../memory-core/dist/dreaming/canonical-provenance.js';
import { consolidateSavedFacts, type PersonalDreamParams } from '../src/personal-dream.js';

const AGENT = 'a';
const NOW = new Date('2026-09-30T12:00:00.000Z');
const DAY = '2026-09-29';
const logger = { info() {}, warn() {} };
// Consolidation inference declines, forcing the deterministic append-only path.
const subagent = { complete: async () => ({ text: 'no structured consolidation output' }) };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'personal-dream-'));
  const store = await MarkdownStore.open(join(root, 'repo'));
  const notes = new NoteRepository(store);
  return { root, store, notes, scratchRoot: join(root, 'scratch') };
}

async function run(ctx: Awaited<ReturnType<typeof fixture>>, options: Partial<PersonalDreamParams> = {}) {
  const scratch = await DreamWorkspace.create({ scratchRoot: ctx.scratchRoot, agent: AGENT, store: ctx.store, now: NOW });
  try {
    const sweep = await withConsolidationSources(() => consolidateSavedFacts({ workspace: scratch, subagent, logger, ...options }));
    if (!sweep.result.failed) await scratch.commit(sweep.plans);
    return sweep.result;
  } finally { await scratch.close(); }
}

/** Pathless creates become canonical daily journal entries with sidecar metadata. */
async function seedJournal(notes: NoteRepository, texts: string[], dayIso = DAY) {
  for (const [index, text] of texts.entries()) {
    await notes.write(AGENT, { operation: 'create', content: text }, `journal-${texts.length}-${index}`, { now: new Date(dayIso + 'T15:00:00.000Z') });
  }
  return `memory/${dayIso}.md`;
}

/** Hand-builds a legacy frontmatter note (<day>-<uuid>.md era) plus its write ledger. */
async function seedLegacy(store: MarkdownStore, path: string, body: string, options: { trusted?: boolean; tags?: string[]; day?: string } = {}) {
  const trusted = options.trusted ?? true;
  const day = options.day ?? '2026-09-28';
  const provenance = {
    originClass: (trusted ? 'agent' : 'untrusted') as 'agent' | 'untrusted',
    sessionKind: 'unknown' as const,
    observedAt: Date.parse(day + 'T12:00:00.000Z'),
  };
  const metadata: NoteMetadata = {
    schema_version: 1, id: randomUUID(), agent_id: AGENT, tags: options.tags ?? [],
    created_at: day + 'T12:00:00.000Z', updated_at: day + 'T12:00:00.000Z', provenance,
  };
  const content = renderMarkdown(metadata, body.endsWith('\n') ? body : body + '\n');
  const snapshot = store.snapshot();
  const changes = new Map<string, string | null>([[`agents/${AGENT}/${path}`, content]]);
  if (trusted) {
    const ledger = canonicalArtifactProvenanceChange({ agent: AGENT, path, before: '', after: parseMarkdown(content).parserView, provenance, snapshot });
    if (ledger) changes.set(...ledger);
  }
  await store.commitAgentSnapshot(AGENT, snapshot, changes);
}

async function readRecalls(ctx: Awaited<ReturnType<typeof fixture>>) {
  const scratch = await DreamWorkspace.create({ scratchRoot: ctx.scratchRoot, agent: AGENT, store: ctx.store, now: NOW });
  try { return await readShortTermRecallEntries({ workspaceDir: scratch.root, nowMs: NOW.getTime() }); }
  finally { await scratch.close(); }
}
it.each(['unavailable', 'mismatch', 'source-lost', 'locked-mismatch', 'capped-output', 'partial-marker', 'neighbor-marker'] as const)('does not checkpoint an unproven complete source claim (%s)', async mode => {
  const ctx = await fixture();
  let scratch: DreamWorkspace | undefined;
  try {
    const full = 'n'.repeat(800) + '\nUse encrypted backups.';
    const path = await seedJournal(ctx.notes, [full]);
    scratch = await DreamWorkspace.create({ scratchRoot: ctx.scratchRoot, agent: AGENT, store: ctx.store, now: NOW });
    const workspaceDir = scratch.root;
    await recordShortTermRecalls({ workspaceDir, query: 'strict-claim-test', results: [{ path, startLine: 1, endLine: 2, snippet: full, identitySnippet: full, source: 'memory', score: 1, provenance: agentProvenance }], signalType: 'daily', dayBucket: DAY, nowMs: NOW.getTime() });
    const candidates = await rankShortTermPromotionCandidates({ workspaceDir, minScore: 0, minRecallCount: 0, minUniqueQueries: 0, nowMs: NOW.getTime() });
    expect(candidates).toHaveLength(1);
    if (mode === 'source-lost') await writeFile(join(workspaceDir, path), 'n'.repeat(800) + '\n');
    const existingMarker = mode.endsWith('marker');
    const partialMemory = `## Earlier partial write\n<!-- openclaw-memory-promotion:${candidates[0]!.key} -->\n- ${'n'.repeat(800)}\n` + (mode === 'neighbor-marker' ? `- ${full}\n` : '');
    if (existingMarker) await writeFile(join(workspaceDir, 'MEMORY.md'), partialMemory);
    let resolutions = 0;
    const { result: outcome } = await withConsolidationSources(() => applyShortTermPromotions({
      agentId: AGENT, workspaceAgentIds: [AGENT], workspaceDir, candidates, limit: 1, minScore: 0, minRecallCount: 0, minUniqueQueries: 0, nowMs: NOW.getTime(), memoryFileMaxChars: 10000, maxPromotedSnippetTokens: mode === 'capped-output' ? 160 : 2500,
      fullSourceClaims: () => { resolutions++; return mode === 'unavailable' ? undefined : mode === 'mismatch' || (mode === 'locked-mismatch' && resolutions > 1) ? full + ' Changed claim.' : full; },
      consolidation: { subagent, logger },
    }));
    expect(outcome.applied).toBe(0);
    expect(outcome.rejectedCandidates).toHaveLength(1);
    expect(outcome.rejectedCandidates[0]?.reason).toMatch(/full source claim|source (rehydration|content)/);
    expect((await readShortTermRecallEntries({ workspaceDir, nowMs: NOW.getTime() }))[0]?.promotedAt).toBeUndefined();
    if (existingMarker) expect(await readFile(join(workspaceDir, 'MEMORY.md'), 'utf8')).toBe(partialMemory);
    else await expect(readFile(join(workspaceDir, 'MEMORY.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await scratch.close(); scratch = undefined;
    const repaired = await run(ctx);
    expect(repaired).toMatchObject({ candidates: 1, applied: 1, failed: 0 });
    expect(ctx.notes.read(AGENT, 'MEMORY.md').body).toContain('Use encrypted backups.');
    expect(await run(ctx)).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
  } finally { await scratch?.close(); await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

it('preserves multiline journal and legacy suffixes through promotion, checkpoint and retry', async () => {
  const ctx = await fixture();
  try {
    const journalFact = 'j'.repeat(800) + '\nUse encrypted backups.';
    const legacyFact = 'l'.repeat(800) + '\nNever store keys alongside backups.';
    const journalPath = await seedJournal(ctx.notes, [journalFact]);
    const legacyPath = `memory/2026-09-28-${randomUUID()}.md`;
    await seedLegacy(ctx.store, legacyPath, legacyFact);
    const originals = [ctx.notes.read(AGENT, journalPath).content, ctx.notes.read(AGENT, legacyPath).content];
    const first = await run(ctx);
    expect(first).toMatchObject({ candidates: 2, applied: 2, failed: 0, degraded: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    expect.soft(memory.body).toContain(journalFact.replace('\n', ' '));
    expect.soft(memory.body).toContain(legacyFact.replace('\n', ' '));
    const recalls = await readRecalls(ctx);
    for (const path of [journalPath, legacyPath]) {
      const entries = recalls.filter(entry => entry.path === path);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.promotedAt).toBeDefined();
      expect(memory.entries.some(entry => entry.sources.includes(path))).toBe(true);
    }
    const replay = await run(ctx);
    expect(replay).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
    const after = ctx.notes.read(AGENT, 'MEMORY.md');
    expect(after.content).toBe(memory.content);
    expect.soft(after.body).toContain('Use encrypted backups.');
    expect.soft(after.body).toContain('Never store keys alongside backups.');
    expect([ctx.notes.read(AGENT, journalPath).content, ctx.notes.read(AGENT, legacyPath).content]).toEqual(originals);
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

const agentProvenance = { originClass: 'agent' as const, sessionKind: 'unknown' as const, observedAt: Date.parse(DAY + 'T12:00:00.000Z') };
const untrustedProvenance = { originClass: 'untrusted' as const, sessionKind: 'unknown' as const, observedAt: Date.parse(DAY + 'T12:00:00.000Z') };

it('consolidates journal entries and legacy notes into MEMORY.md with attribution, then no-ops', async () => {
  const ctx = await fixture();
  try {
    const journalPath = await seedJournal(ctx.notes, ['Backups moved to S3 Glacier.', 'The reverse proxy fronts the memory service.']);
    const legacyPath = `memory/2026-09-28-${randomUUID()}.md`;
    await seedLegacy(ctx.store, legacyPath, 'Prefers bun over npm.', { tags: ['tooling'] });
    const outcome = await run(ctx);
    expect(outcome).toMatchObject({ candidates: 3, applied: 3, deferred: 0, degraded: 0, failed: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    expect(memory.body).toContain('Backups moved to S3 Glacier.');
    expect(memory.body).toContain('The reverse proxy fronts the memory service.');
    expect(memory.body).toContain('Prefers bun over npm.');
    expect(memory.body).toContain('openclaw-memory-promotion');
    // Saved facts are file-observation signals; no search recall was fabricated.
    const recalls = await readRecalls(ctx);
    expect(recalls).toHaveLength(3);
    for (const entry of recalls) {
      expect(entry.recallCount).toBe(0);
      expect(entry.dailyCount).toBe(1);
      expect(entry.promotedAt).toBeDefined();
    }
    // Entry-level attribution: provenance, tags, and source paths survive.
    expect(memory.entries.length).toBeGreaterThanOrEqual(3);
    const bySource = new Map(memory.entries.map(entry => [entry.sources.join(','), entry]));
    const journalEntry = bySource.get(journalPath);
    const legacyEntry = bySource.get(legacyPath);
    expect(journalEntry?.provenance.originClass).toBe('agent');
    expect(legacyEntry?.provenance.originClass).toBe('agent');
    expect(legacyEntry?.tags).toContain('tooling');
    // Originals are preserved byte-for-byte.
    expect(ctx.notes.read(AGENT, journalPath).body).toBe('Backups moved to S3 Glacier.\n\nThe reverse proxy fronts the memory service.\n');
    expect(ctx.notes.read(AGENT, legacyPath).body).toBe('Prefers bun over npm.\n');
    // Retry: nothing left to promote, no signal inflation, identical MEMORY.md.
    const before = memory.body;
    const second = await run(ctx);
    expect(second).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
    expect(ctx.notes.read(AGENT, 'MEMORY.md').body).toBe(before);
    const after = await readRecalls(ctx);
    expect(after.map(entry => entry.dailyCount)).toEqual([1, 1, 1]);
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('consolidates facts beyond the 800-char recall snippet cap, including same-prefix suffixes', async () => {
  const ctx = await fixture();
  try {
    // Shared prefix of exactly 800 chars: both store snippets truncate to the
    // same bytes; only the full claim identity keeps the facts distinct.
    const prefix = 'Shared context prelude. ' + 'x'.repeat(776);
    expect(prefix.length).toBe(800);
    const longAlpha = prefix + ' SUFFIX-ALPHA sets the backup window.';
    const longBeta = prefix + ' SUFFIX-BETA picks the restore region.';
    const journalPath = await seedJournal(ctx.notes, [longAlpha, longBeta]);
    const legacyPath = 'memory/2026-09-28-' + randomUUID() + '.md';
    const longLegacy = prefix + ' SUFFIX-GAMMA-LEGACY keeps the archive bucket.';
    await seedLegacy(ctx.store, legacyPath, longLegacy);
    const outcome = await run(ctx);
    expect(outcome).toMatchObject({ candidates: 3, applied: 3, deferred: 0, degraded: 0, failed: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    // Full suffix content survives into MEMORY.md, not the truncated prefix.
    expect(memory.body).toContain('SUFFIX-ALPHA sets the backup window.');
    expect(memory.body).toContain('SUFFIX-BETA picks the restore region.');
    expect(memory.body).toContain('SUFFIX-GAMMA-LEGACY keeps the archive bucket.');
    // Same-prefix journal facts land as distinct entries with source attribution.
    const journalEntries = memory.entries.filter(entry => entry.sources.includes(journalPath));
    expect(journalEntries).toHaveLength(2);
    expect(memory.entries.some(entry => entry.sources.includes(legacyPath))).toBe(true);
    for (const entry of memory.entries) expect(entry.provenance.originClass).toBe('agent');
    // No-op retry: no re-candidacy from prefix collision, byte-identical MEMORY.md.
    const before = memory.body;
    const second = await run(ctx);
    expect(second).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
    expect(ctx.notes.read(AGENT, 'MEMORY.md').body).toBe(before);
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('promotes a fact that replaced a promoted fact at the same coordinates', async () => {
  const ctx = await fixture();
  try {
    const path = 'memory/2026-09-28-' + randomUUID() + '.md';
    await seedLegacy(ctx.store, path, 'Original fact alpha.');
    const first = await run(ctx);
    expect(first).toMatchObject({ candidates: 1, applied: 1, failed: 0 });
    // Ledger-tracked replace: same path, same line coordinates, new text.
    const doc = ctx.notes.read(AGENT, path);
    const content = renderMarkdown(doc.metadata, 'Replacement fact bravo.\n');
    const snapshot = ctx.store.snapshot();
    const changes = new Map([['agents/' + AGENT + '/' + path, content]]);
    const ledger = canonicalArtifactProvenanceChange({ agent: AGENT, path, before: doc.parserView, after: parseMarkdown(content).parserView, provenance: doc.metadata.provenance, snapshot });
    if (ledger) changes.set(...ledger);
    await ctx.store.commitAgentSnapshot(AGENT, snapshot, changes);
    expect(ctx.notes.read(AGENT, path).metadata.provenance.originClass).toBe('agent');
    const second = await run(ctx);
    expect(second).toMatchObject({ candidates: 1, applied: 1, failed: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    expect(memory.body).toContain('Replacement fact bravo.');
    const third = await run(ctx);
    expect(third).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
    expect(ctx.notes.read(AGENT, 'MEMORY.md').body).toBe(memory.body);
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('keeps full suffix content of over-2KiB same-prefix facts within the overall budget', async () => {
  const ctx = await fixture();
  try {
    const prefix = 'Preamble for the long record. ' + 'z'.repeat(2570);
    expect(prefix.length).toBe(2600);
    const longA = prefix + ' SUFFIX-DELTA locks the cabinet.';
    const longB = prefix + ' SUFFIX-EPSILON waters the plants.';
    const journalPath = await seedJournal(ctx.notes, [longA, longB]);
    const outcome = await run(ctx);
    expect(outcome).toMatchObject({ candidates: 2, applied: 2, deferred: 0, degraded: 0, failed: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    expect(memory.body).toContain('SUFFIX-DELTA locks the cabinet.');
    expect(memory.body).toContain('SUFFIX-EPSILON waters the plants.');
    expect(memory.body).toContain('z'.repeat(2000)); // far past any 800/2048 cut
    expect(memory.entries.filter(entry => entry.sources.includes(journalPath))).toHaveLength(2);
    const before = memory.body;
    const second = await run(ctx);
    expect(second).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
    expect(ctx.notes.read(AGENT, 'MEMORY.md').body).toBe(before);
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('reports oversize facts as degraded without truncating or checkpointing', async () => {
  const ctx = await fixture();
  try {
    const huge = 'Oversize fact body. ' + 'q'.repeat(12000);
    const path = 'memory/2026-09-28-' + randomUUID() + '.md';
    await seedLegacy(ctx.store, path, huge);
    const outcome = await run(ctx);
    expect(outcome).toMatchObject({ candidates: 0, applied: 0, degraded: 1, failed: 0 });
    expect(outcome.reason).toContain('budget');
    expect(() => ctx.notes.read(AGENT, 'MEMORY.md')).toThrow(); // no truncated write
    const recalls = await readRecalls(ctx);
    expect(recalls).toHaveLength(1);
    expect(recalls[0]!.promotedAt).toBeUndefined(); // not checkpointed
    const retry = await run(ctx);
    expect(retry).toMatchObject({ candidates: 0, applied: 0, degraded: 1, failed: 0 });
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('excludes untrusted and externally edited notes while consolidating trusted facts', async () => {
  const ctx = await fixture();
  try {
    await seedJournal(ctx.notes, ['A trusted saved fact.']);
    await seedLegacy(ctx.store, 'memory/2026-09-28-' + randomUUID() + '.md', 'An untrusted pasted fact.', { trusted: false });
    const tamperedPath = 'memory/2026-09-27.md';
    await seedLegacy(ctx.store, tamperedPath, 'Original honest fact.', { day: '2026-09-27' });
    // An external edit changes bytes without touching the write ledger.
    const tampered = ctx.notes.read(AGENT, tamperedPath);
    const snapshot = ctx.store.snapshot();
    await ctx.store.commitAgentSnapshot(AGENT, snapshot, new Map([
      [`agents/${AGENT}/${tamperedPath}`, renderMarkdown({ ...tampered.metadata, updated_at: '2026-09-27T13:00:00.000Z' }, 'Silently replaced fact.\n')],
    ]));
    const outcome = await run(ctx);
    expect(outcome).toMatchObject({ candidates: 1, applied: 1, deferred: 0, degraded: 0, failed: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    expect(memory.body).toContain('A trusted saved fact.');
    expect(memory.body).not.toContain('untrusted pasted fact');
    expect(memory.body).not.toContain('Silently replaced fact');
    expect(memory.body).not.toContain('Original honest fact');
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('keeps only trusted entries from a mixed-provenance journal day', async () => {
  const ctx = await fixture();
  try {
    const journalPath = await seedJournal(ctx.notes, ['Shared fact alpha.']);
    // Both entries are written through the ledger-tracked service path; the
    // sidecar is then adjusted out-of-band to mark only the second entry
    // untrusted (the content file and its write ledger stay valid).
    const created = ctx.notes.read(AGENT, journalPath);
    await ctx.notes.write(AGENT, { operation: 'append', path: journalPath, content: 'Private leak beta.', expected_revision: created.revision }, 'journal-append-1', { now: new Date(DAY + 'T16:00:00.000Z') });
    const doc = ctx.notes.read(AGENT, journalPath);
    expect(doc.body).toBe('Shared fact alpha.\n\nPrivate leak beta.\n');
    expect(doc.entries).toHaveLength(2);
    const entries = doc.entries.map((entry, index) => (index === 0 ? entry : { ...entry, provenance: untrustedProvenance }));
    const snapshot = ctx.store.snapshot();
    await ctx.store.commitAgentSnapshot(AGENT, snapshot, new Map([
      ['agents/' + AGENT + '/.state/artifacts/' + sha256(journalPath) + '.md', encodeRecord(AGENT, 'artifact', journalPath, { ...doc.metadata, entries })],
    ]));
    const outcome = await run(ctx);
    expect(outcome).toMatchObject({ candidates: 1, applied: 1, deferred: 0, degraded: 0, failed: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    expect(memory.body).toContain('Shared fact alpha.');
    expect(memory.body).not.toContain('Private leak beta');
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('honors the run limit and drains the backlog across runs', async () => {
  const ctx = await fixture();
  try {
    await seedJournal(ctx.notes, ['Fact one.', 'Fact two.', 'Fact three.']);
    const first = await run(ctx, { limit: 2 });
    expect(first).toMatchObject({ candidates: 2, applied: 2, deferred: 1, failed: 0 });
    const second = await run(ctx, { limit: 2 });
    expect(second).toMatchObject({ candidates: 1, applied: 1, deferred: 0, failed: 0 });
    const memory = ctx.notes.read(AGENT, 'MEMORY.md');
    expect(memory.body).toContain('Fact one.');
    expect(memory.body).toContain('Fact two.');
    expect(memory.body).toContain('Fact three.');
    const third = await run(ctx, { limit: 2 });
    expect(third).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('does not duplicate a fact the owner already curated into MEMORY.md', async () => {
  const ctx = await fixture();
  try {
    await ctx.notes.write(AGENT, { operation: 'create', path: 'MEMORY.md', content: '- Existing fact.\n' }, 'curated-1', { now: NOW });
    await seedJournal(ctx.notes, ['Existing fact.']);
    const before = ctx.notes.read(AGENT, 'MEMORY.md').body;
    const outcome = await run(ctx);
    expect(outcome).toMatchObject({ candidates: 0, applied: 0, failed: 0 });
    expect(outcome.reason).toBeDefined();
    expect(ctx.notes.read(AGENT, 'MEMORY.md').body).toBe(before);
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);

it('reports failure on corrupt recall state without touching canonical memory', async () => {
  const ctx = await fixture();
  try {
    await seedJournal(ctx.notes, ['A fact that must stay put.']);
    const snapshot = ctx.store.snapshot();
    await ctx.store.commitAgentSnapshot(AGENT, snapshot, new Map([
      ['agents/' + AGENT + '/.state/records/short-term-recall/' + sha256('corrupt') + '.md', 'not a canonical record'],
    ]));
    const outcome = await run(ctx);
    expect(outcome.failed).toBe(1);
    expect(outcome.applied).toBe(0);
    expect(outcome.reason).toBeDefined();
    expect(() => ctx.notes.read(AGENT, 'MEMORY.md')).toThrow();
    // A clean retry after the corrupt record is removed consolidates normally.
    const current = ctx.store.snapshot();
    await ctx.store.commitAgentSnapshot(AGENT, current, new Map([['agents/' + AGENT + '/.state/records/short-term-recall/' + sha256('corrupt') + '.md', null]]));
    const retry = await run(ctx);
    expect(retry).toMatchObject({ candidates: 1, applied: 1, failed: 0 });
  } finally { await ctx.store.close(); await rm(ctx.root, { recursive: true, force: true }); }
}, 30000);
