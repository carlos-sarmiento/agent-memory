/**
 * Saved-fact ("personal dream") consolidation.
 *
 * Bootstraps and grows MEMORY.md from trusted saved fact notes — legacy
 * frontmatter daily notes (including `memory/<day>-<uuid>.md` names) and
 * canonical daily journal entries — without fabricating search-recall
 * telemetry and without weakening the upstream source-loss guards.
 *
 * How it works, inside an active DreamWorkspace scratch:
 *  1. Selects eligible facts. Legacy ordinary notes require an effective
 *     whole-document provenance of owner/agent (the read path already overlays
 *     the artifact-provenance ledger, so imported, untrusted, and externally
 *     edited files are downgraded before this module sees them). Canonical
 *     daily journals are filtered per entry: each artifactEntries() key and
 *     text_hash must match a sidecar entry whose provenance is owner/agent, so
 *     a mixed-provenance day contributes only its trusted entries. Facts saved
 *     through the REST/MCP bucket API carry sessionKind 'unknown'; origin
 *     class, not session kind, decides trust for saved facts.
 *  2. Registers new facts in the workspace recall store as daily file-
 *     observation signals (the same mechanism daily ingestion uses, with an
 *     explicit __personal_dream__:<day> query and dedupeByQueryPerDay so
 *     retries never inflate signal counts). No search recall is invented:
 *     recallCount stays 0 unless a real search recorded one.
 *  3. Hands the candidates to applyShortTermPromotions with the ranking
 *     thresholds zeroed. Every durable guard stays active: origin blocking,
 *     contamination filtering, live-source rehydration (a fact whose text no
 *     longer appears in its file is rejected, not promoted), MEMORY.md
 *     budget compaction, prior-entry-loss validation, promotedAt no-repeat
 *     marking, and the memory-entry-origins ledger. When a consolidation
 *     subagent is supplied, applyShortTermPromotions tries consolidateMemory
 *     first and falls back to deterministic append-only sections.
 *  4. The file-level write-provenance quarantine is left fully intact (it is
 *     deliberately one-way: once a file is untrusted, only a ledger-tracked
 *     agent write can re-mark it, and this module never attempts to). Entry
 *     trust composes with it: a journal written entirely through ledger-
 *     tracked service writes keeps an 'agent' file mark and step 1 keeps only
 *     its trusted entries; a journal whose content changed outside the ledger
 *     is quarantined as a whole, entries included — by design.
 *
 * The recall-store promotedAt marks are the checkpoint: they are ordinary
 * .state records, so DreamWorkspace.changes() commits them atomically with
 * the MEMORY.md write, and an aborted run publishes nothing. A retried run
 * re-selects only facts that were never promoted.
 *
 * Runner integration:
 *   const sweep = await withConsolidationSources(() =>
 *     consolidateSavedFacts({ workspace, subagent, logger, timezone }));
 *   const outcome = sweep.result;
 *   const changes = await workspace.changes(sweep.plans); // or commit(plans)
 */
import {
  artifactEntries,
  isDailyNotePath,
  parseMarkdown,
  MemoryError,
  type DreamWorkspace,
  type EntryMetadata,
  type NoteDocument,
} from '@oripoto/memory-core';
import {
  readShortTermRecallEntries,
  recordShortTermRecalls,
} from '../../memory-core/dist/upstream/short-term-promotion-record.js';
import { applyShortTermPromotions } from '../../memory-core/dist/upstream/short-term-promotion-apply.js';
import type {
  PromotionCandidate,
  ShortTermRecallEntry,
} from '../../memory-core/dist/upstream/short-term-promotion-types.js';
import type { DreamingCompletion } from '../../memory-core/dist/upstream/host/dreaming-completion.js';
import { buildClaimHash, normalizeSnippet } from '../../memory-core/dist/upstream/short-term-promotion-utils.js';
import type { MemoryEntryProvenance } from '../../memory-core/dist/upstream/host/types.js';

export interface PersonalDreamLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface PersonalDreamOutcome {
  /** Eligible trusted facts selected for this run (after the run limit). */
  candidates: number;
  /** Facts actually consolidated into MEMORY.md. */
  applied: number;
  /** Eligible facts skipped because the run limit was reached. */
  deferred: number;
  /** Selected candidates rejected by an apply-time safety guard (retryable). */
  degraded: number;
  /** 1 when the run failed before/while applying; scratch state is uncommitted. */
  failed: number;
  /** Human-readable reason for empty/degraded/failed outcomes. */
  reason?: string;
}

export interface PersonalDreamParams {
  /** Active dream scratch for the agent being consolidated. */
  workspace: DreamWorkspace;
  /** Optional consolidation inference; omitted means append-only sections. */
  subagent?: DreamingCompletion;
  /** Optional inference model override passed to the subagent. */
  model?: string;
  /** Run timestamp; defaults to the workspace clock so commits stay aligned. */
  nowMs?: number;
  timezone?: string;
  logger?: PersonalDreamLogger;
  /** Maximum facts consolidated per run. Defaults to 10. */
  limit?: number;
  /** MEMORY.md size budget in characters. Defaults to the upstream 10000. */
  memoryFileMaxChars?: number;
  /**
   * Per-fact snippet budget in estimated tokens (upstream display guard,
   * ~4 chars/token). Defaults to memoryFileMaxChars / 4 so a fact up to the
   * overall MEMORY.md budget consolidates whole; larger facts are reported
   * degraded, never silently truncated and checkpointed.
   */
  maxPromotedSnippetTokens?: number;
}

const DEFAULT_LIMIT = 10;
// Mirrors DEFAULT_MEMORY_FILE_MAX_CHARS in upstream host/dreaming-config.ts.
const DEFAULT_MEMORY_FILE_MAX_CHARS = 10000;
// Mirrors DAILY_INGESTION_SCORE in upstream dreaming-phases.ts: a saved fact is
// a file-observation signal, not a search recall, and is scored like one.
const DAILY_OBSERVATION_SCORE = 0.62;
const QUERY_PREFIX = '__personal_dream__:';
// Daily-shaped ordinary notes: canonical journals and legacy <day>-<suffix>.md.
const FACT_PATH_RE = /^memory\/(\d{4}-\d{2}-\d{2})(?:-[^/]+)?\.md$/;
const NOOP_LOGGER: PersonalDreamLogger = { info() {}, warn() {} };

const trusted = (provenance: MemoryEntryProvenance | undefined): provenance is MemoryEntryProvenance =>
  provenance?.originClass === 'owner' || provenance?.originClass === 'agent';

interface SavedFact {
  path: string;
  day: string;
  text: string;
  startLine: number;
  endLine: number;
  provenance: MemoryEntryProvenance;
}

/** Whitespace-insensitive identity used only for run-local dedupe. */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Stable fact identity: source path plus the upstream full-text claim hash.
 * buildClaimHash hashes the whitespace-normalized full identity — the same
 * computation recordShortTermRecalls applies before its 800-char store
 * truncation — so long facts and same-prefix suffixes stay distinct, and a
 * note replace-edited at identical coordinates registers as a NEW fact
 * instead of being masked by the old promoted recall entry.
 */
function claimOf(fact: SavedFact): string {
  return fact.path + '\n' + buildClaimHash(fact.text);
}
function claimOfEntry(entry: ShortTermRecallEntry): string | undefined {
  return entry.claimHash ? entry.path + '\n' + entry.claimHash : undefined;
}

/** Mirrors the upstream display-size guard (maxTokens * 4 chars; 0 = unlimited). */
function factFitsSnippetBudget(text: string, maxTokens: number): boolean {
  if (maxTokens === 0) return true;
  const normalized = normalizeSnippet(text).replace(/^[-*+] +/, '').trim();
  return normalized.length <= maxTokens * 4;
}

/** Journal entries whose sidecar metadata matches by key and text hash. */
function journalFacts(doc: NoteDocument): SavedFact[] {
  const sidecar = new Map<string, EntryMetadata>(doc.entries.map(entry => [entry.key + '\n' + entry.text_hash, entry]));
  const facts: SavedFact[] = [];
  for (const entry of artifactEntries(doc.path, doc.body)) {
    const metadata = sidecar.get(entry.key + '\n' + entry.text_hash);
    if (!metadata || !trusted(metadata.provenance)) continue;
    const text = entry.text.trim();
    if (!text) continue;
    // Journals are plain artifacts: parserView === body, coordinates are direct.
    facts.push({ path: doc.path, day: doc.path.slice(7, 17), text, startLine: entry.startLine, endLine: entry.endLine, provenance: metadata.provenance });
  }
  return facts;
}

/** Legacy frontmatter daily notes: one fact per note, whole-document trust. */
function legacyFacts(doc: NoteDocument): SavedFact[] {
  if (!trusted(doc.metadata.provenance)) return [];
  const match = FACT_PATH_RE.exec(doc.path);
  if (!match) return [];
  const bodyLines = doc.body.split('\n');
  const first = bodyLines.findIndex(line => line.trim().length > 0);
  if (first === -1) return [];
  let last = bodyLines.length - 1;
  while (last > first && bodyLines[last]!.trim().length === 0) last--;
  const text = bodyLines.slice(first, last + 1).join('\n').trim();
  if (!text) return [];
  // Frontmatter notes keep their metadata line offsets in parserView.
  const prefixLines = parseMarkdown(doc.content).prefixLines;
  return [{ path: doc.path, day: match[1]!, text, startLine: prefixLines + first + 1, endLine: prefixLines + last + 1, provenance: doc.metadata.provenance }];
}

/** Every trusted saved fact in the workspace, oldest days first. */
function selectSavedFacts(workspace: DreamWorkspace): SavedFact[] {
  const facts: SavedFact[] = [];
  for (const doc of workspace.documents.values()) {
    if (!FACT_PATH_RE.test(doc.path)) continue;
    facts.push(...(doc.entryArtifact && isDailyNotePath(doc.path) ? journalFacts(doc) : legacyFacts(doc)));
  }
  const seen = new Set<string>();
  return facts
    .filter(fact => {
      const identity = normalizeText(fact.text);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.path.localeCompare(b.path) || a.startLine - b.startLine);
}

function toCandidate(entry: ShortTermRecallEntry, nowMs: number, snippet: string): PromotionCandidate {
  const signalCount = Math.max(0, entry.recallCount) + Math.max(0, entry.dailyCount) + Math.max(0, entry.groundedCount);
  const firstMs = Date.parse(entry.firstRecalledAt);
  const ageDays = Number.isFinite(firstMs) ? Math.max(0, (nowMs - firstMs) / 86400000) : 0;
  const avgScore = signalCount > 0 ? Math.max(0, entry.totalScore) / signalCount : 0;
  return {
    key: entry.key,
    path: entry.path,
    startLine: entry.startLine,
    endLine: entry.endLine,
    source: 'memory',
    snippet,
    recallCount: entry.recallCount,
    dailyCount: entry.dailyCount,
    groundedCount: entry.groundedCount,
    signalCount,
    avgScore,
    maxScore: entry.maxScore,
    uniqueQueries: entry.queryHashes.length,
    ...(entry.claimHash ? { claimHash: entry.claimHash } : {}),
    ...(entry.projectKey ? { projectKey: entry.projectKey } : {}),
    firstRecalledAt: entry.firstRecalledAt,
    lastRecalledAt: entry.lastRecalledAt,
    ageDays,
    score: avgScore,
    recallDays: entry.recallDays,
    conceptTags: entry.conceptTags,
    // Informational only; applyShortTermPromotions never re-reads components.
    components: {
      frequency: Math.log1p(signalCount) / Math.log1p(10),
      relevance: avgScore,
      diversity: Math.min(1, entry.queryHashes.length / 5),
      recency: Math.exp((-ageDays * Math.LN2) / 14),
      consolidation: entry.recallDays.length <= 1 ? 0.2 : 0.6,
      conceptual: Math.min(1, entry.conceptTags.length / 6),
    },
    ...(entry.provenance ? { provenance: entry.provenance } : {}),
  };
}

/**
 * Consolidates one bounded batch of trusted saved facts into MEMORY.md inside
 * the current scratch. Never writes outside the workspace; commit/rollback is
 * the caller's transaction. Safe to call again after any outcome.
 */
export async function consolidateSavedFacts(params: PersonalDreamParams): Promise<PersonalDreamOutcome> {
  const { workspace } = params;
  const logger = params.logger ?? NOOP_LOGGER;
  const nowMs = params.nowMs ?? workspace.now.getTime();
  const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT));
  const empty = (reason: string): PersonalDreamOutcome => ({ candidates: 0, applied: 0, deferred: 0, degraded: 0, failed: 0, reason });
  try {
    const facts = selectSavedFacts(workspace);
    if (facts.length === 0) return empty('no eligible saved facts');
    const existingMemory = workspace.documents.get('MEMORY.md')?.body ?? '';
    const curated = normalizeText(existingMemory);
    const workspaceDir = workspace.root;

    // Already-tracked facts are not re-registered; retries add no signals.
    const tracked = new Set(
      (await readShortTermRecallEntries({ workspaceDir, nowMs }))
        .map(claimOfEntry)
        .filter((value): value is string => value !== undefined),
    );
    const fresh = facts.filter(fact => !tracked.has(claimOf(fact)));
    const byDay = new Map<string, SavedFact[]>();
    for (const fact of fresh) {
      const group = byDay.get(fact.day) ?? [];
      group.push(fact);
      byDay.set(fact.day, group);
    }
    for (const [day, group] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
      await recordShortTermRecalls({
        workspaceDir,
        query: QUERY_PREFIX + day,
        results: group.map(fact => ({
          path: fact.path,
          startLine: fact.startLine,
          endLine: fact.endLine,
          score: DAILY_OBSERVATION_SCORE,
          snippet: fact.text,
          identitySnippet: fact.text,
          source: 'memory' as const,
          provenance: fact.provenance,
        })),
        signalType: 'daily',
        dedupeByQueryPerDay: true,
        dayBucket: day,
        nowMs,
        ...(params.timezone ? { timezone: params.timezone } : {}),
      });
    }

    const wanted = new Map(facts.map(fact => [claimOf(fact), fact]));
    const pending = (await readShortTermRecallEntries({ workspaceDir, nowMs }))
      .filter(entry => !entry.promotedAt && trusted(entry.provenance))
      .map(entry => {
        const claim = claimOfEntry(entry);
        return { entry, fact: claim === undefined ? undefined : wanted.get(claim) };
      })
      .filter((pair): pair is { entry: ShortTermRecallEntry; fact: SavedFact } => pair.fact !== undefined);
    // Never duplicate a fact the owner already curated into MEMORY.md by hand.
    const unpromoted = pending.filter(pair => !curated.includes(normalizeText(pair.fact.text)));
    const memoryFileMaxChars = Math.max(0, Math.floor(params.memoryFileMaxChars ?? DEFAULT_MEMORY_FILE_MAX_CHARS));
    // Derived from the overall curated budget (~4 chars per estimated token):
    // a fact up to the full MEMORY.md budget consolidates whole.
    const maxPromotedSnippetTokens = Math.max(0, Math.floor(params.maxPromotedSnippetTokens ?? Math.ceil(memoryFileMaxChars / 4)));
    // Facts beyond the per-fact budget are reported degraded — never silently
    // truncated and checkpointed as if fully promoted. They stay eligible for
    // a later run after the owner trims or splits them.
    const promotable: typeof unpromoted = [];
    let oversized = 0;
    for (const pair of unpromoted) {
      if (factFitsSnippetBudget(pair.fact.text, maxPromotedSnippetTokens)) promotable.push(pair);
      else oversized++;
    }
    const ordered = promotable
      .sort((a, b) => a.entry.firstRecalledAt.localeCompare(b.entry.firstRecalledAt) || a.entry.key.localeCompare(b.entry.key))
      // Candidates carry the FULL source text; the truncated store snippet
      // stays inside the recall store. Live-source rehydration still pins the
      // text to the file before anything is written.
      .map(pair => toCandidate(pair.entry, nowMs, pair.fact.text));
    // Full-claim handoff: the resolver vouches only for facts parsed in this
    // run, matched by entry key + source path + authoritative claimHash;
    // applyShortTermPromotions re-validates the hash before use.
    const fullClaims = new Map<string, { key: string; text: string }>();
    for (const pair of promotable) {
      if (pair.entry.claimHash) {
        fullClaims.set(pair.entry.path + '\n' + pair.entry.claimHash, { key: pair.entry.key, text: pair.fact.text });
      }
    }
    const selected = ordered.slice(0, limit);
    const deferred = ordered.length - selected.length;
    if (selected.length === 0) {
      if (oversized > 0) {
        return { candidates: 0, applied: 0, deferred: 0, degraded: oversized, failed: 0, reason: oversized + ' saved fact(s) exceed the per-fact snippet budget; not promoted' };
      }
      return empty(pending.length > 0 ? 'all eligible facts are already curated or promoted' : 'no eligible saved facts');
    }

    const result = await applyShortTermPromotions({
      agentId: workspace.agent,
      workspaceAgentIds: [workspace.agent],
      workspaceDir,
      candidates: selected,
      limit,
      minScore: 0,
      minRecallCount: 0,
      minUniqueQueries: 0,
      nowMs,
      ...(params.timezone ? { timezone: params.timezone } : {}),
      memoryFileMaxChars,
      maxPromotedSnippetTokens,
      fullSourceClaims: (request) => {
        const record = fullClaims.get(request.path + '\n' + request.claimHash);
        return record && record.key === request.key ? record.text : undefined;
      },
      consolidation: {
        ...(params.subagent ? { subagent: params.subagent } : {}),
        ...(params.model ? { model: params.model } : {}),
        logger,
      },
    });
    for (const rejected of result.rejectedCandidates) {
      logger.warn(`personal-dream: candidate ${rejected.candidate.key} rejected (${rejected.reason})`);
    }
    return {
      candidates: selected.length,
      applied: result.applied,
      deferred,
      degraded: result.rejectedCandidates.length + oversized,
      failed: 0,
      ...(result.rejectedCandidates.length > 0
        ? { reason: result.rejectedCandidates[0]!.reason }
        : oversized > 0
          ? { reason: oversized + ' saved fact(s) exceed the per-fact snippet budget; not promoted' }
          : {}),
    };
  } catch (error) {
    const reason = error instanceof MemoryError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
    logger.warn(`personal-dream: consolidation failed (${reason})`);
    return { candidates: 0, applied: 0, deferred: 0, degraded: 0, failed: 1, reason };
  }
}
