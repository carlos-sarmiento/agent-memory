import {describe, expect, it} from 'vitest';
import {joinLines, splitLines} from '../ui/line-diff.js';
import {splitDiff, type SplitDiff, type SplitDiffRow} from '../ui/split-diff.js';

/** Join the cell texts of one side in row order -> normalized document text ('' for a zero-line side). */
function sideText(rows: readonly SplitDiffRow[], side: 'before' | 'after'): string {
  const texts: string[] = [];
  for (const row of rows) {
    const cell = row[side];
    if (cell !== null) texts.push(cell.text);
  }
  // joinLines is the canonical LF form: a trailing blank line keeps its newline.
  return joinLines(texts);
}

/** Canonical LF form of a document; '' for the zero-line document (null included). */
function normalized(value: string | null): string {
  return joinLines(splitLines(value));
}

/** Assert both sides reconstruct exactly from their per-side cell texts. */
function expectRoundTrip(split: SplitDiff, before: string | null, after: string | null): void {
  expect(sideText(split.rows, 'before')).toBe(normalized(before));
  expect(sideText(split.rows, 'after')).toBe(normalized(after));
}

/** Every row carries at least one cell; the side's cell line numbers run 1..N in row order. */
function expectSideOrdering(split: SplitDiff, before: string | null, after: string | null): void {
  let beforeSeen = 0;
  let afterSeen = 0;
  for (const row of split.rows) {
    if (row.before === null && row.after === null) throw new Error('Row has no cells at all');
    const beforeCell = row.before;
    const afterCell = row.after;
    if (beforeCell !== null) {
      beforeSeen++;
      expect(beforeCell.kind).toBe(beforeCell.kind === 'context' ? 'context' : 'del');
      expect(beforeCell.lineNumber).toBe(beforeSeen);
      if (beforeCell.kind === 'context') expect(afterCell).not.toBeNull();
    }
    if (afterCell !== null) {
      afterSeen++;
      expect(afterCell.kind).toBe(afterCell.kind === 'context' ? 'context' : 'add');
      expect(afterCell.lineNumber).toBe(afterSeen);
      if (afterCell.kind === 'context') expect(beforeCell).not.toBeNull();
    }
  }
  expect(beforeSeen).toBe(splitLines(before).length);
  expect(afterSeen).toBe(splitLines(after).length);
}

/** Collect the kind letters per row, null sides as '.', for compact assertions. */
function rowSignatures(rows: readonly SplitDiffRow[]): string[] {
  return rows.map((row) => (row.before?.kind[0] ?? '.') + (row.after?.kind[0] ?? '.'));
}

describe('split-diff no change', () => {
  it('includes every unchanged line as aligned context rows for identical documents', () => {
    const split = splitDiff('a\nb\nc', 'a\nb\nc');
    expect(split.rows).toHaveLength(3);
    expect(split.rows[0]).toEqual({
      before: {kind: 'context', text: 'a', lineNumber: 1},
      after: {kind: 'context', text: 'a', lineNumber: 1},
    });
    expect(split.rows[2]).toEqual({
      before: {kind: 'context', text: 'c', lineNumber: 3},
      after: {kind: 'context', text: 'c', lineNumber: 3},
    });
    expect(split.added).toBe(0);
    expect(split.removed).toBe(0);
    expect(split.complete).toBe(true);
    expectRoundTrip(split, 'a\nb\nc', 'a\nb\nc');
  });
  it('produces no rows for two zero-line documents', () => {
    for (const [before, after] of [
      [null, null],
      [null, ''],
      ['', null],
      ['', ''],
    ] as const) {
      const split = splitDiff(before, after);
      expect(split.rows).toEqual([]);
      expect(split.added).toBe(0);
      expect(split.removed).toBe(0);
      expect(split.complete).toBe(true);
      expectRoundTrip(split, before, after);
    }
  });
});

describe('split-diff prefix and suffix changes', () => {
  it('aligns a replaced first line and keeps the rest as context', () => {
    const split = splitDiff('a\nb\nc', 'A\nb\nc');
    expect(split.rows).toHaveLength(3);
    expect(rowSignatures(split.rows)).toEqual(['da', 'cc', 'cc']);
    expect(split.rows[0]).toEqual({
      before: {kind: 'del', text: 'a', lineNumber: 1},
      after: {kind: 'add', text: 'A', lineNumber: 1},
    });
    expect(split.rows[1]).toEqual({
      before: {kind: 'context', text: 'b', lineNumber: 2},
      after: {kind: 'context', text: 'b', lineNumber: 2},
    });
    expect(split.added).toBe(1);
    expect(split.removed).toBe(1);
    expect(split.complete).toBe(true);
    expectRoundTrip(split, 'a\nb\nc', 'A\nb\nc');
  });
  it('aligns a replaced last line and keeps the prefix as context', () => {
    const split = splitDiff('a\nb', 'a\nB');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'da']);
    expect(split.rows[1]).toEqual({
      before: {kind: 'del', text: 'b', lineNumber: 2},
      after: {kind: 'add', text: 'B', lineNumber: 2},
    });
    expectRoundTrip(split, 'a\nb', 'a\nB');
  });
  it('keeps middle context between a prefix deletion and a suffix addition', () => {
    const split = splitDiff('F\na\nb\nc', 'a\nb\nc\nZ');
    expect(rowSignatures(split.rows)).toEqual(['d.', 'cc', 'cc', 'cc', '.a']);
    expect(split.rows[0]).toEqual({
      before: {kind: 'del', text: 'F', lineNumber: 1},
      after: null,
    });
    expect(split.rows[4]).toEqual({
      before: null,
      after: {kind: 'add', text: 'Z', lineNumber: 4},
    });
    expect(split.added).toBe(1);
    expect(split.removed).toBe(1);
    expectRoundTrip(split, 'F\na\nb\nc', 'a\nb\nc\nZ');
  });
});

describe('split-diff repeated lines', () => {
  it('deletes the last occurrence of a repeated line and keeps per-side ordering', () => {
    const split = splitDiff('a\na\na', 'a\na');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'cc', 'd.']);
    expect(split.rows[2]).toEqual({
      before: {kind: 'del', text: 'a', lineNumber: 3},
      after: null,
    });
    expect(split.added).toBe(0);
    expect(split.removed).toBe(1);
    expectRoundTrip(split, 'a\na\na', 'a\na');
  });
  it('inserts a repeated line at its exact position', () => {
    const split = splitDiff('a\na', 'a\na\na');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'cc', '.a']);
    expect(split.rows[2]).toEqual({
      before: null,
      after: {kind: 'add', text: 'a', lineNumber: 3},
    });
    expectRoundTrip(split, 'a\na', 'a\na\na');
  });
  it('aligns replacements inside a run of identical lines', () => {
    const split = splitDiff('x\nx\nx', 'x\ny\nx');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'da', 'cc']);
    expect(split.rows[1]).toEqual({
      before: {kind: 'del', text: 'x', lineNumber: 2},
      after: {kind: 'add', text: 'y', lineNumber: 2},
    });
    expectRoundTrip(split, 'x\nx\nx', 'x\ny\nx');
  });
});

describe('split-diff insertion and deletion at boundaries', () => {
  it('inserts at document start with before-side gaps', () => {
    const split = splitDiff('a\nb', 'N\na\nb');
    expect(rowSignatures(split.rows)).toEqual(['.a', 'cc', 'cc']);
    expect(split.rows[0]).toEqual({
      before: null,
      after: {kind: 'add', text: 'N', lineNumber: 1},
    });
    expect(split.rows[1].after?.lineNumber).toBe(2);
    expectRoundTrip(split, 'a\nb', 'N\na\nb');
  });
  it('deletes at document start with after-side gaps', () => {
    const split = splitDiff('F\na\nb', 'a\nb');
    expect(rowSignatures(split.rows)).toEqual(['d.', 'cc', 'cc']);
    expect(split.rows[0]).toEqual({
      before: {kind: 'del', text: 'F', lineNumber: 1},
      after: null,
    });
    expect(split.rows[1].before?.lineNumber).toBe(2);
    expectRoundTrip(split, 'F\na\nb', 'a\nb');
  });
  it('appends at document end and deletes at document end', () => {
    const append = splitDiff('a', 'a\nZ');
    expect(rowSignatures(append.rows)).toEqual(['cc', '.a']);
    expect(append.rows[1]).toEqual({
      before: null,
      after: {kind: 'add', text: 'Z', lineNumber: 2},
    });
    const remove = splitDiff('a\nZ', 'a');
    expect(rowSignatures(remove.rows)).toEqual(['cc', 'd.']);
    expect(remove.rows[1]).toEqual({
      before: {kind: 'del', text: 'Z', lineNumber: 2},
      after: null,
    });
    expectRoundTrip(append, 'a', 'a\nZ');
    expectRoundTrip(remove, 'a\nZ', 'a');
  });
  it('shows a created document as all after-side rows and a deleted document as all before-side rows', () => {
    const created = splitDiff(null, 'one\ntwo');
    expect(created.rows).toEqual([
      {before: null, after: {kind: 'add', text: 'one', lineNumber: 1}},
      {before: null, after: {kind: 'add', text: 'two', lineNumber: 2}},
    ]);
    expect(created.added).toBe(2);
    expect(created.removed).toBe(0);
    expect(created.complete).toBe(true);
    expectRoundTrip(created, null, 'one\ntwo');

    const removed = splitDiff('one\ntwo', null);
    expect(removed.rows).toEqual([
      {before: {kind: 'del', text: 'one', lineNumber: 1}, after: null},
      {before: {kind: 'del', text: 'two', lineNumber: 2}, after: null},
    ]);
    expect(removed.added).toBe(0);
    expect(removed.removed).toBe(2);
    expectRoundTrip(removed, 'one\ntwo', null);
  });
});

describe('split-diff differing replacement sizes', () => {
  it('pairs one deleted line with one added line and gaps the extra additions', () => {
    const split = splitDiff('a\nb\nc', 'a\nX\nY\nc');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'da', '.a', 'cc']);
    expect(split.rows[1]).toEqual({
      before: {kind: 'del', text: 'b', lineNumber: 2},
      after: {kind: 'add', text: 'X', lineNumber: 2},
    });
    expect(split.rows[2]).toEqual({
      before: null,
      after: {kind: 'add', text: 'Y', lineNumber: 3},
    });
    expect(split.added).toBe(2);
    expect(split.removed).toBe(1);
    expect(split.complete).toBe(true);
    expectRoundTrip(split, 'a\nb\nc', 'a\nX\nY\nc');
  });
  it('gaps the extra deletions when the replacement shrinks', () => {
    const split = splitDiff('a\nb\nc\nd', 'a\nX\nc');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'da', 'cc', 'd.']);
    expect(split.rows[1]).toEqual({
      before: {kind: 'del', text: 'b', lineNumber: 2},
      after: {kind: 'add', text: 'X', lineNumber: 2},
    });
    expect(split.rows[3]).toEqual({
      before: {kind: 'del', text: 'd', lineNumber: 4},
      after: null,
    });
    expect(split.added).toBe(1);
    expect(split.removed).toBe(2);
    expectRoundTrip(split, 'a\nb\nc\nd', 'a\nX\nc');
  });
  it('pairs equal replacement sizes fully', () => {
    const split = splitDiff('a\nb\nc', 'a\nB\nC');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'da', 'da']);
    expect(split.rows[2]).toEqual({
      before: {kind: 'del', text: 'c', lineNumber: 3},
      after: {kind: 'add', text: 'C', lineNumber: 3},
    });
    expectRoundTrip(split, 'a\nb\nc', 'a\nB\nC');
  });
});

describe('split-diff whitespace, empty lines, and line endings', () => {
  it('treats a whitespace-only edit as a one-row replacement', () => {
    const split = splitDiff('a  ', 'a');
    expect(rowSignatures(split.rows)).toEqual(['da']);
    expect(split.rows[0]).toEqual({
      before: {kind: 'del', text: 'a  ', lineNumber: 1},
      after: {kind: 'add', text: 'a', lineNumber: 1},
    });
    expectRoundTrip(split, 'a  ', 'a');
  });
  it('treats a trailing newline as no phantom line and a trailing blank line as real content', () => {
    const same = splitDiff('a', 'a\n');
    expect(rowSignatures(same.rows)).toEqual(['cc']);
    expect(same.added).toBe(0);
    expect(same.removed).toBe(0);

    const split = splitDiff('a', 'a\n\n');
    expect(rowSignatures(split.rows)).toEqual(['cc', '.a']);
    expect(split.rows[1]).toEqual({
      before: null,
      after: {kind: 'add', text: '', lineNumber: 2},
    });
    expectRoundTrip(split, 'a', 'a\n\n');
  });
  it('normalizes CRLF against LF for both documents', () => {
    const split = splitDiff('a\r\nb', 'A\r\nb');
    expect(rowSignatures(split.rows)).toEqual(['da', 'cc']);
    expect(split.added).toBe(1);
    expect(split.removed).toBe(1);
    expect(split.complete).toBe(true);
    expectRoundTrip(split, 'a\r\nb', 'A\r\nb');
  });
  it('treats CRLF and LF documents as identical when the content matches', () => {
    const split = splitDiff('a\r\nb\r', 'a\nb');
    expect(split.rows).toHaveLength(2);
    expect(rowSignatures(split.rows)).toEqual(['cc', 'cc']);
    expect(split.added).toBe(0);
    expect(split.removed).toBe(0);
  });
  it('handles empty-string documents against real content', () => {
    const split = splitDiff('', 'x');
    expect(split.rows).toEqual([{before: null, after: {kind: 'add', text: 'x', lineNumber: 1}}]);
    expect(split.added).toBe(1);
    expectRoundTrip(split, '', 'x');
  });
});

describe('split-diff alignment gaps for separate changes', () => {
  it('keeps separate deletions and insertions as gap rows instead of crossing pairs', () => {
    const split = splitDiff('a\nD\nb\nE\nz', 'a\nb\nz');
    expect(rowSignatures(split.rows)).toEqual(['cc', 'd.', 'cc', 'd.', 'cc']);
    expect(split.rows[1]).toEqual({before: {kind: 'del', text: 'D', lineNumber: 2}, after: null});
    expect(split.rows[3]).toEqual({before: {kind: 'del', text: 'E', lineNumber: 4}, after: null});
    expectRoundTrip(split, 'a\nD\nb\nE\nz', 'a\nb\nz');
  });
});

describe('split-diff per-side reconstruction', () => {
  it('reconstructs both documents and keeps exact per-side line numbering for 300 random pairs', () => {
    const alphabet = ['a', 'b', 'c'];
    let seed = 0x5eed;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let iter = 0; iter < 300; iter++) {
      const n = Math.floor(rand() * 13);
      const m = Math.floor(rand() * 13);
      const a = Array.from({length: n}, () => alphabet[Math.floor(rand() * 3)]);
      const b = Array.from({length: m}, () => alphabet[Math.floor(rand() * 3)]);
      const split = splitDiff(a.join('\n'), b.join('\n'));
      expect(split.complete).toBe(true);
      expectRoundTrip(split, a.join('\n'), b.join('\n'));
      expectSideOrdering(split, a.join('\n'), b.join('\n'));
    }
  });
  it('reconstructs a mixed document with both directions of change', () => {
    const before = ['1', '2', 'D', '4', '5', 'R', '7'].join('\n');
    const after = ['1', '2', 'I', '4', '5', 'R2', '7', '8'].join('\n');
    const split = splitDiff(before, after);
    expectRoundTrip(split, before, after);
    expectSideOrdering(split, before, after);
    // The replaced R line aligns on the same position on both sides.
    expect(split.rows[5]).toEqual({
      before: {kind: 'del', text: 'R', lineNumber: 6},
      after: {kind: 'add', text: 'R2', lineNumber: 6},
    });
  });
});

describe('split-diff huge work-budget fallbacks', () => {
  it('aligns 150,001 fully different lines 1:1 without argument-spread overflow', () => {
    const count = 150_001;
    const before = Array.from({length: count}, () => 'a').join('\n');
    const after = Array.from({length: count}, () => 'b').join('\n');
    const startedAt = Date.now();
    const split = splitDiff(before, after);
    const elapsedMs = Date.now() - startedAt;
    expect(split.complete).toBe(false);
    expect(split.added).toBe(count);
    expect(split.removed).toBe(count);
    expect(split.rows).toHaveLength(count);
    expect(split.rows[0]).toEqual({
      before: {kind: 'del', text: 'a', lineNumber: 1},
      after: {kind: 'add', text: 'b', lineNumber: 1},
    });
    const last = split.rows[count - 1];
    expect(last).toEqual({
      before: {kind: 'del', text: 'a', lineNumber: count},
      after: {kind: 'add', text: 'b', lineNumber: count},
    });
    expect(elapsedMs).toBeLessThan(10000);
    expectRoundTrip(split, before, after);
  });
  it('preserves prefix/suffix context around an unbounded middle with trailing gaps', () => {
    const midCount = 150_000;
    const before = 'top\n' + Array.from({length: midCount}, () => 'a').join('\n') + '\nbottom';
    const after = 'top\n' + Array.from({length: midCount + 3}, () => 'b').join('\n') + '\nbottom';
    const split = splitDiff(before, after);
    expect(split.complete).toBe(false);
    expect(split.added).toBe(midCount + 3);
    expect(split.removed).toBe(midCount);
    // top context + paired middle + 3 gap rows + bottom context.
    expect(split.rows).toHaveLength(midCount + 5);
    expect(split.rows[0]).toEqual({
      before: {kind: 'context', text: 'top', lineNumber: 1},
      after: {kind: 'context', text: 'top', lineNumber: 1},
    });
    const lastGap = split.rows[midCount + 3];
    expect(lastGap).toEqual({
      before: null,
      after: {kind: 'add', text: 'b', lineNumber: midCount + 4},
    });
    const bottom = split.rows[split.rows.length - 1];
    expect(bottom).toEqual({
      before: {kind: 'context', text: 'bottom', lineNumber: midCount + 2},
      after: {kind: 'context', text: 'bottom', lineNumber: midCount + 5},
    });
    expectRoundTrip(split, before, after);
  });
});
