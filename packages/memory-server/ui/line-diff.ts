/**
 * Pure unified line-diff helpers for the memory dashboard's before/after
 * change viewer. No React, no DOM: safe to unit test in isolation.
 *
 * Algorithm (deliberately simple and bounded)
 * -------------------------------------------
 * 1. Both documents are normalized to LF line lists (a trailing newline is
 *    not a phantom line; '' and null are both zero-line documents).
 * 2. The common prefix and suffix are stripped in O(before + after) —
 *    this dominates for mostly-equal documents (the real case: a dream
 *    rewriting a few lines of a long note).
 * 3. The remaining middle is solved exactly with a flat-array LCS DP,
 *    bounded by `maxWork` (before x after line product, default
 *    1_000_000). Below the bound the result is optimal; above it the
 *    middle degrades to "delete all + insert all" and `complete` is
 *    false. The script is still valid: reconstruction round-trips.
 * 4. Reconstruction walks the base document once and consumes exactly the
 *    lines each hunk covers (O(document size)).
 */

export type DiffLineKind = 'add' | 'del' | 'context';

export interface DiffLine {
  readonly kind: DiffLineKind;
  /** Line content without its trailing newline; '' for a blank line. */
  readonly text: string;
  /** 1-based line number in the before document; null when absent (pure additions). */
  readonly oldLine: number | null;
  /** 1-based line number in the after document; null when absent (pure deletions). */
  readonly newLine: number | null;
}

export interface DiffHunk {
  /** 1-based start line in the before document, or the count of before lines preceding a pure insertion (0 at document start). */
  readonly oldStart: number;
  /** Number of before lines (context + deletions) inside the hunk. */
  readonly oldCount: number;
  /** 1-based start line in the after document, or the count of after lines preceding a pure deletion (0 at document start). */
  readonly newStart: number;
  /** Number of after lines (context + additions) inside the hunk. */
  readonly newCount: number;
  readonly lines: readonly DiffLine[];
}

export interface LineDiff {
  readonly hunks: readonly DiffHunk[];
  /** Every hunk line in order (context + changes). Empty when nothing changed. */
  readonly lines: readonly DiffLine[];
  readonly added: number;
  readonly removed: number;
  readonly beforeLines: number;
  readonly afterLines: number;
  /** false when the work budget forced a coarse (full replacement) middle. */
  readonly complete: boolean;
}

export interface LineDiffOptions {
  /** Unchanged context lines before/after each change. Default 3. */
  context?: number;
  /** Max before x after line product for the exact middle solve. Default 1_000_000. */
  maxWork?: number;
}



const DEFAULT_CONTEXT = 3;
const DEFAULT_MAX_WORK = 1_000_000;

/** Split a document into lines. null -> []; '' -> []; a trailing newline is not a phantom line. */
export function splitLines(value: string | null): string[] {
  if (value === null || value === '') return [];
  const parts = value.replace(/\r\n?/g, '\n').split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Join lines back with LF. null stays null; [] -> ''; a trailing blank line keeps its newline. */
export function joinLines(lines: readonly string[] | null): string | null {
  if (lines === null) return null;
  if (lines.length === 0) return '';
  const out = lines.join('\n');
  return lines[lines.length - 1] === '' ? out + '\n' : out;
}

/** Read a line by index; returns '' when the index is out of range (callers pass valid indices). */
function lineAt(lines: readonly string[], index: number): string {
  return lines[index] ?? '';
}

/**
 * Exact LCS edit script for the middle segment as op codes
 * (0 keep, 1 delete from before, 2 insert from after) using a flat
 * Int32Array DP — allocation is (n+1)*(m+1) ints, bounded by the caller.
 */
function integerAt(values: Int32Array, index: number): number {
  const value = values[index];
  if (value === undefined) throw new RangeError('Diff index is outside the allocated work buffer');
  return value;
}

function lcsOps(a: Int32Array, b: Int32Array, i0: number, j0: number, n: number, m: number): Int32Array {
  // dp[i][j] = LCS of a[i0+i .. i0+n) and b[j0+j .. j0+m), stored at i*cols + j.
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = i * cols;
    const below = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j--) {
      dp[row + j] = a[i0 + i] === b[j0 + j] ? integerAt(dp, below + j + 1) + 1 : Math.max(integerAt(dp, below + j), integerAt(dp, row + j + 1));
    }
  }
  const ops = new Int32Array(n + m);
  let w = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i0 + i] === b[j0 + j]) {
      ops[w++] = 0;
      i++;
      j++;
    } else if (integerAt(dp, (i + 1) * cols + j) >= integerAt(dp, i * cols + j + 1)) {
      ops[w++] = 1;
      i++;
    } else {
      ops[w++] = 2;
      j++;
    }
  }
  for (; i < n; i++) ops[w++] = 1;
  for (; j < m; j++) ops[w++] = 2;
  return ops.subarray(0, w);
}

/** Compute a unified line diff with bounded work. null -> zero lines. */
export function lineDiff(before: string | null, after: string | null, options?: LineDiffOptions): LineDiff {
  const context = options?.context ?? DEFAULT_CONTEXT;
  const maxWork = options?.maxWork ?? DEFAULT_MAX_WORK;
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const n = beforeLines.length;
  const m = afterLines.length;

  // ONE shared id map for both sides: per-array maps would make distinct
  // lines at the same index compare equal by id collision.
  const idMap = new Map<string, number>();
  const idOf = (line: string): number => {
    const id = idMap.get(line);
    if (id !== undefined) return id;
    const next = idMap.size;
    idMap.set(line, next);
    return next;
  };
  const a = Int32Array.from(beforeLines, idOf);
  const b = Int32Array.from(afterLines, idOf);

  // Strip the common prefix and suffix in linear time.
  let p = 0;
  while (p < n && p < m && a[p] === b[p]) p++;
  let s = 0;
  while (s < n - p && s < m - p && a[n - 1 - s] === b[m - 1 - s]) s++;
  const midN = n - p - s;
  const midM = m - p - s;

  const complete = midN * midM <= maxWork;
  let middle: Int32Array;
  if (complete && midN > 0 && midM > 0) {
    middle = lcsOps(a, b, p, p, midN, midM);
  } else {
    middle = new Int32Array(midN + midM);
    middle.fill(1, 0, midN);
    middle.fill(2, midN);
  }
  // Allocate only emitted operations: spare zeroes would fabricate keep lines.
  const ops = new Int32Array(p + middle.length + s);
  ops.set(middle, p);

  // Prefix counts of consumed before/after lines, for 1-based numbering.
  const oldPos = new Int32Array(ops.length + 1);
  const newPos = new Int32Array(ops.length + 1);
  let added = 0;
  let removed = 0;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    oldPos[k + 1] = integerAt(oldPos, k) + (op === 0 || op === 1 ? 1 : 0);
    newPos[k + 1] = integerAt(newPos, k) + (op === 0 || op === 2 ? 1 : 0);
    if (op === 2) added++;
    else if (op === 1) removed++;
  }

  const hunks: DiffHunk[] = [];
  const flush = (from: number, to: number): void => {
    const lines: DiffLine[] = [];
    for (let k = from; k < to; k++) {
      const op = ops[k];
      const kind: DiffLineKind = op === 2 ? 'add' : op === 1 ? 'del' : 'context';
      lines.push({
        kind,
        text: op === 2 ? lineAt(afterLines, integerAt(newPos, k)) : lineAt(beforeLines, integerAt(oldPos, k)),
        oldLine: op === 2 ? null : integerAt(oldPos, k) + 1,
        newLine: op === 1 ? null : integerAt(newPos, k) + 1,
      });
    }
    let oldCount = 0;
    let newCount = 0;
    for (let k = from; k < to; k++) {
      const op = ops[k];
      if (op !== 2) oldCount++;
      if (op !== 1) newCount++;
    }
    hunks.push({
      oldStart: oldCount === 0 ? integerAt(oldPos, from) : integerAt(oldPos, from) + 1,
      oldCount,
      newStart: newCount === 0 ? integerAt(newPos, from) : integerAt(newPos, from) + 1,
      newCount,
      lines,
    });
  };

  // Changes belong to one hunk when fewer than 2*context UNCHANGED lines
  // separate them; adjacent del/add ops (a replacement) always merge.
  let regionStart = -1;
  let prevChange = -1;
  let keepsSinceChange = 0;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op !== 0) {
      if (regionStart === -1) {
        regionStart = k;
      } else if (keepsSinceChange > 2 * context) {
        flush(Math.max(regionStart - context, 0), Math.min(prevChange + context + 1, ops.length));
        regionStart = k;
      }
      prevChange = k;
      keepsSinceChange = 0;
    } else if (prevChange !== -1) {
      keepsSinceChange++;
    }
  }
  if (regionStart !== -1) {
    flush(Math.max(regionStart - context, 0), Math.min(prevChange + context + 1, ops.length));
  }

  const allLines: DiffLine[] = [];
  // A replacement hunk can exceed the engine's call-argument limit.
  for (const hunk of hunks) {
    for (const line of hunk.lines) allLines.push(line);
  }

  return {hunks, lines: allLines, added, removed, beforeLines: n, afterLines: m, complete};
}

// ---------------------------------------------------------------------------
// Reconstruction
// ---------------------------------------------------------------------------

function applyOps(base: string | null, diff: LineDiff, target: 'before' | 'after'): string | null {
  const baseLines = splitLines(base);
  const out: string[] = [];
  let i = 0;
  for (const hunk of diff.hunks) {
    // Zero-count ranges anchor between lines; nonempty ranges are 1-based.
    const anchor = target === 'after'
      ? hunk.oldStart - (hunk.oldCount === 0 ? 0 : 1)
      : hunk.newStart - (hunk.newCount === 0 ? 0 : 1);
    const baseIdx = Math.max(0, anchor);
    while (i < baseIdx) {
      out.push(lineAt(baseLines, i));
      i++;
    }
    for (const line of hunk.lines) {
      // A hunk line consumes a base line exactly when it exists on the
      // base side: context always; deletions only when reconstructing the
      // after doc; additions only when reconstructing the before doc.
      const consumesBase = target === 'after' ? line.kind !== 'add' : line.kind !== 'del';
      const emit = line.kind === 'context' || (target === 'after' ? line.kind === 'add' : line.kind === 'del');
      if (consumesBase) {
        if (emit) out.push(lineAt(baseLines, i));
        i++;
      } else if (emit) {
        out.push(line.text);
      }
    }
  }
  while (i < baseLines.length) {
    out.push(lineAt(baseLines, i));
    i++;
  }
  if (base === null && out.length === 0) return null;
  return joinLines(out);
}

/**
 * Apply the diff to the before document -> normalized after document.
 * An empty result is '' (a zero-line document); null is returned only when
 * the input base itself was null and nothing is produced.
 */
export function reconstructAfter(before: string | null, diff: LineDiff): string | null {
  return applyOps(before, diff, 'after');
}

/** Apply the diff backwards to the after document -> normalized before document. */
export function reconstructBefore(after: string | null, diff: LineDiff): string | null {
  return applyOps(after, diff, 'before');
}

// ---------------------------------------------------------------------------
// Unified text + CodeBlock tokenizer / syntax theme
// ---------------------------------------------------------------------------

function hunkRange(start: number, count: number): string {
  if (count === 1) return String(start);
  return String(start) + ',' + String(count);
}

/** Render the diff as unified-diff text for a CodeBlock (hunks + '...' elision markers). */
export function renderUnifiedDiff(diff: LineDiff): string {
  if (diff.hunks.length === 0) return '';
  const out: string[] = [];
  let idx = 0;
  for (const hunk of diff.hunks) {
    const leading =
      idx === 0 &&
      (hunk.oldStart > 1 || (hunk.oldCount === 0 && hunk.oldStart > 0) || hunk.newStart > 1 || (hunk.newCount === 0 && hunk.newStart > 0));
    if (idx > 0 || leading) out.push('...');
    out.push('@@ -' + hunkRange(hunk.oldStart, hunk.oldCount) + ' +' + hunkRange(hunk.newStart, hunk.newCount) + ' @@');
    for (const line of hunk.lines) {
      out.push((line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ') + line.text);
    }
    idx++;
  }
  const last = diff.hunks[diff.hunks.length - 1];
  if (last !== undefined && (last.oldStart + Math.max(0, last.oldCount - 1) < diff.beforeLines || last.newStart + Math.max(0, last.newCount - 1) < diff.afterLines)) {
    out.push('...');
  }
  return out.join('\n');
}
