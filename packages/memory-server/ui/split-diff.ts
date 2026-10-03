/**
 * Pure aligned side-by-side (split) full-document diff model for the memory
 * dashboard's before/after change viewer. No React, no DOM: safe to unit
 * test in isolation.
 *
 * Built on lineDiff called with full document context, so the op stream
 * covers EVERY line of both documents - no hunks, no elision.
 *
 * Alignment
 * ---------
 * - A context line occupies one row with the same line on both sides.
 * - A change block is a maximal run of non-context lines between context
 *   lines. Within a block the deletions and additions are paired one
 *   deleted line with one added line, each in its original per-side order;
 *   the longer side leaves gaps (null) for its surplus lines. This covers
 *   unequal replacement sizes and, under lineDiff's work-budget fallback
 *   (delete-all + insert-all), aligns the whole changed middle 1:1.
 * - Per-side order and exact 1-based line numbering are always preserved:
 *   each document line appears exactly once on its side, and the side's
 *   cell line numbers run 1..N in row order, so reconstructing either
 *   document from its side's cell texts is exact.
 *
 * Complexity is O(document size) per side for the aligned build, on top of
 * lineDiff's own bounded work. Rows are appended, never spread or built by
 * recursion, so 150k+ changed lines do not hit call-argument or stack
 * limits.
 */

import {lineDiff, splitLines} from './line-diff.js';
import type {DiffLine} from './line-diff.js';

export type SplitDiffKind = 'context' | 'add' | 'del';

export interface SplitDiffCell {
  readonly kind: SplitDiffKind;
  /** Line content without its trailing newline; '' for a blank line. */
  readonly text: string;
  /** 1-based line number in the document this cell belongs to. */
  readonly lineNumber: number;
}

export interface SplitDiffRow {
  readonly before: SplitDiffCell | null;
  readonly after: SplitDiffCell | null;
}

export interface SplitDiff {
  readonly rows: readonly SplitDiffRow[];
  readonly added: number;
  readonly removed: number;
  /** false when lineDiff's work budget forced a coarse (full replacement) middle. */
  readonly complete: boolean;
}

/** 1-based line number of a diff line on the side it belongs to (throws when absent). */
function sideLineNumber(line: DiffLine, side: 'before' | 'after'): number {
  const number = side === 'before' ? line.oldLine : line.newLine;
  if (number === null) throw new RangeError('Diff line has no line number on its side');
  return number;
}

/**
 * Compute the aligned side-by-side view of two full documents.
 *
 * null is a zero-line document; CRLF and lone-CR line endings are
 * normalized exactly like lineDiff, and a trailing newline is not a
 * phantom line. Identical documents still produce rows: one context row
 * per line on both sides.
 */
export function splitDiff(before: string | null, after: string | null): SplitDiff {
  // Full document context: any run of unchanged lines between two changes
  // is at most n + m long, so a context value of n + m can never exceed the
  // merge threshold - every line stays in the stream, one side by side.
  const context = splitLines(before).length + splitLines(after).length;
  const diff = lineDiff(before, after, {context});
  const lines = diff.lines;

  const rows: SplitDiffRow[] = [];

  if (lines.length === 0) {
    // Identical documents: every line is unchanged context on both sides.
    const beforeLines = splitLines(before);
    for (let k = 0; k < beforeLines.length; k++) {
      const text = beforeLines[k] ?? '';
      const lineNumber = k + 1;
      rows.push({
        before: {kind: 'context', text, lineNumber},
        after: {kind: 'context', text, lineNumber},
      });
    }
    return {rows, added: 0, removed: 0, complete: diff.complete};
  }

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === 'context') {
      rows.push({
        before: {kind: 'context', text: line.text, lineNumber: sideLineNumber(line, 'before')},
        after: {kind: 'context', text: line.text, lineNumber: sideLineNumber(line, 'after')},
      });
      i++;
      continue;
    }
    // Maximal run of non-context lines: one change block.
    let j = i;
    while (j < lines.length && lines[j]!.kind !== 'context') j++;
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    for (let k = i; k < j; k++) {
      const blockLine = lines[k]!;
      if (blockLine.kind === 'del') dels.push(blockLine);
      else adds.push(blockLine);
    }
    // Pair one deleted line with one added line in per-side order; the
    // surplus lines of the longer side become gap rows.
    const pairCount = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairCount; k++) {
      const del = dels[k];
      const add = adds[k];
      rows.push({
        before: del === undefined ? null : {kind: 'del', text: del.text, lineNumber: sideLineNumber(del, 'before')},
        after: add === undefined ? null : {kind: 'add', text: add.text, lineNumber: sideLineNumber(add, 'after')},
      });
    }
    i = j;
  }

  return {rows, added: diff.added, removed: diff.removed, complete: diff.complete};
}
