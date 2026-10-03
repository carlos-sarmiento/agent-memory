import {describe, expect, it} from 'vitest';
import {
  joinLines,
  lineDiff,
  reconstructAfter,
  reconstructBefore,
  renderUnifiedDiff,
  splitLines,
} from '../ui/line-diff.js';

/** Reference LCS length over line arrays (n, m small). */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({length: n + 1}, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]?.[j] === undefined || (a[i] === b[j] ? (dp[i]![j] = dp[i + 1]![j + 1]! + 1) : (dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)));
    }
  }
  return dp[0]?.[0] ?? 0;
}

function kinds(diff: ReturnType<typeof lineDiff>): string {
  return diff.lines.map((l) => l.kind[0]).join('');
}

describe('line-diff line semantics', () => {
  it('splits null and empty into zero lines and ignores a trailing newline', () => {
    expect(splitLines(null)).toEqual([]);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a\n')).toEqual(['a']);
    expect(splitLines('a')).toEqual(['a']);
    expect(splitLines('\n')).toEqual(['']);
    expect(splitLines('a\n\nb')).toEqual(['a', '', 'b']);
  });
  it('normalizes CRLF and lone CR line endings', () => {
    expect(splitLines('a\r\nb\r\n')).toEqual(['a', 'b']);
    expect(splitLines('a\rb')).toEqual(['a', 'b']);
    expect(splitLines('a\n')).toEqual(splitLines('a\r\n'));
    expect(lineDiff('a\r\nb\r\n', 'a\nb')).toEqual(expect.objectContaining({hunks: [], added: 0, removed: 0, complete: true}));
  });
  it('treats an absent file and an empty file as identical zero-line documents', () => {
    for (const [before, after] of [
      [null, ''],
      ['', null],
      [null, null],
    ] as const) {
      const diff = lineDiff(before, after);
      expect(diff.hunks).toEqual([]);
      expect(diff.added).toBe(0);
      expect(diff.removed).toBe(0);
      expect(reconstructAfter(before, diff)).toBe(before === null ? null : '');
      expect(reconstructBefore(after, diff)).toBe(after === null ? null : '');
    }
  });
  it('joins lines back with LF and preserves null', () => {
    expect(joinLines(null)).toBeNull();
    expect(joinLines([])).toBe('');
    expect(joinLines(['a', 'b'])).toBe('a\nb');
  });
});

describe('line-diff core changes', () => {
  it('marks the whole file added when the before side is null', () => {
    const diff = lineDiff(null, 'one\ntwo');
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(0);
    expect(diff.beforeLines).toBe(0);
    expect(diff.afterLines).toBe(2);
    expect(diff.hunks).toEqual([{oldStart: 0, oldCount: 0, newStart: 1, newCount: 2, lines: [
      {kind: 'add', text: 'one', oldLine: null, newLine: 1},
      {kind: 'add', text: 'two', oldLine: null, newLine: 2},
    ]}]);
    expect(reconstructAfter(null, diff)).toBe('one\ntwo');
    expect(reconstructBefore('one\ntwo', diff)).toBe(''); // zero-line before document
  });
  it('marks the whole file removed when the after side is null', () => {
    const diff = lineDiff('one\ntwo', null);
    expect(diff.added).toBe(0);
    expect(diff.removed).toBe(2);
    expect(reconstructAfter('one\ntwo', diff)).toBe(''); // zero-line after document
    expect(reconstructBefore(null, diff)).toBe('one\ntwo');
  });
  it('produces no hunks for identical documents', () => {
    const diff = lineDiff('a\nb\nc', 'a\nb\nc');
    expect(diff.hunks).toEqual([]);
    expect(diff.lines).toEqual([]);
    expect(renderUnifiedDiff(diff)).toBe('');
    expect(reconstructAfter('a\nb\nc', diff)).toBe('a\nb\nc');
    expect(reconstructBefore('a\nb\nc', diff)).toBe('a\nb\nc');
  });
  it('detects a single replacement in the middle with context', () => {
    const before = 'l1\nl2\nl3\nl4\nl5\nl6';
    const after = 'l1\nl2\nX3\nl4\nl5\nl6';
    const diff = lineDiff(before, after);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0]).toMatchObject({oldStart: 1, oldCount: 6, newStart: 1, newCount: 6});
    expect(kinds(diff)).toBe('ccdaccc');
    expect(diff.lines[2]).toEqual({kind: 'del', text: 'l3', oldLine: 3, newLine: null});
    expect(diff.lines[3]).toEqual({kind: 'add', text: 'X3', oldLine: null, newLine: 3});
    expect(reconstructAfter(before, diff)).toBe(after);
    expect(reconstructBefore(after, diff)).toBe(before);
  });
  it('handles repeated lines without losing track of positions', () => {
    const diff = lineDiff('a\na\na', 'a\na');
    expect(diff.removed).toBe(1);
    expect(diff.added).toBe(0);
    expect(kinds(diff)).toBe('ccd');
    expect(diff.lines[2]).toEqual({kind: 'del', text: 'a', oldLine: 3, newLine: null});
    expect(reconstructAfter('a\na\na', diff)).toBe('a\na');
    expect(reconstructBefore('a\na', diff)).toBe('a\na\na');

    const diff2 = lineDiff('a\na', 'a\na\na');
    expect(diff2.added).toBe(1);
    expect(diff2.lines[2]).toEqual({kind: 'add', text: 'a', oldLine: null, newLine: 3});
    expect(reconstructAfter('a\na', diff2)).toBe('a\na\na');
  });
  it('counts a trailing blank line as real content', () => {
    const diff = lineDiff('a\n', 'a\n\n');
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(0);
    expect(diff.lines[1]).toEqual({kind: 'add', text: '', oldLine: null, newLine: 2});
    expect(reconstructAfter('a\n', diff)).toBe('a\n\n');
  });
  it('counts whitespace-only edits as changes', () => {
    const diff = lineDiff('a  ', 'a');
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(reconstructAfter('a  ', diff)).toBe('a');
  });
  it('merges adjacent replacements and nearby changes into one hunk', () => {
    // context 0: an adjacent del+add pair is still ONE hunk (a replacement).
    const tight = lineDiff('a\nb\nc\nd', 'a\nZ\nc\nd', {context: 0});
    expect(tight.hunks).toHaveLength(1);
    expect(kinds(tight)).toBe('da');
    expect(tight.hunks[0]).toMatchObject({oldStart: 2, oldCount: 1, newStart: 2, newCount: 1}); // replacements start at the first affected line on both sides
    expect(reconstructAfter('a\nb\nc\nd', tight)).toBe('a\nZ\nc\nd');

    // changes separated by fewer than 2*context lines merge (context 3).
    const before = ['1', '2', '3', '4', '5', '6', '7'].join('\n');
    const after = ['1', '2x', '3', '4', '5x', '6', '7'].join('\n');
    const merged = lineDiff(before, after);
    expect(merged.hunks).toHaveLength(1);
    expect(merged.hunks[0].oldCount).toBe(7);
    expect(merged.added).toBe(2);
    expect(merged.removed).toBe(2);
  });
  it('splits distant changes into separate hunks', () => {
    const lines = Array.from({length: 20}, (_, i) => 'line' + (i + 1));
    const before = lines.join('\n');
    const afterLines = [...lines];
    afterLines[2] = 'CHANGED-3';
    afterLines[17] = 'CHANGED-18';
    const after = afterLines.join('\n');
    const diff = lineDiff(before, after);
    expect(diff.hunks).toHaveLength(2);
    expect(diff.hunks[0]).toMatchObject({oldStart: 1, oldCount: 6, newStart: 1, newCount: 6});
    expect(diff.hunks[1]).toMatchObject({oldStart: 15, oldCount: 6, newStart: 15, newCount: 6});
    expect(kinds(diff)).toBe('ccdaccc' + 'cccdacc');
    expect(reconstructAfter(before, diff)).toBe(after);
  });
});

describe('line-diff bounds and long documents', () => {
  it('diffs a 3000-line document with a 3-line edit as a small hunk', () => {
    const n = 3000;
    const before = Array.from({length: n}, (_, i) => 'entry ' + (i + 1)).join('\n');
    const afterLines = before.split('\n');
    afterLines[1500] = 'entry EDIT-1501';
    afterLines.splice(1500, 0, 'entry NEW-1500a');
    afterLines.splice(1501, 0, 'entry NEW-1500b');
    const after = afterLines.join('\n');
    const startedAt = Date.now();
    const diff = lineDiff(before, after);
    const elapsedMs = Date.now() - startedAt;
    expect(diff.complete).toBe(true);
    expect(diff.added).toBe(3);
    expect(diff.removed).toBe(1);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0].oldCount).toBe(7);
    expect(diff.hunks[0].newCount).toBe(9);
    expect(diff.hunks[0].oldStart).toBe(1498);
    expect(elapsedMs).toBeLessThan(5000);
    expect(reconstructAfter(before, diff)).toBe(after);
    expect(reconstructBefore(after, diff)).toBe(before);
  });
  it('flattens a large replacement fallback without argument-spread overflow', () => {
    const count = 75_000;
    const before = Array.from({length: count}, () => 'a').join('\n');
    const after = Array.from({length: count}, () => 'b').join('\n');
    const diff = lineDiff(before, after);
    expect(diff.complete).toBe(false);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.removed).toBe(count);
    expect(diff.added).toBe(count);
    expect(diff.lines).toHaveLength(count * 2);
    expect(diff.lines[0]).toMatchObject({kind: 'del', text: 'a'});
    expect(diff.lines[count * 2 - 1]).toMatchObject({kind: 'add', text: 'b'});
    expect(renderUnifiedDiff(diff).split('\n')).toHaveLength(count * 2 + 1);
    expect(reconstructAfter(before, diff)).toBe(after);
    expect(reconstructBefore(after, diff)).toBe(before);
  });
  it('flattens a large pure addition without argument-spread overflow', () => {
    const count = 150_000;
    const after = Array.from({length: count}, () => 'added').join('\n');
    const diff = lineDiff(null, after);
    expect(diff.complete).toBe(true);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.removed).toBe(0);
    expect(diff.added).toBe(count);
    expect(diff.lines).toHaveLength(count);
    expect(diff.lines[0]).toMatchObject({kind: 'add', text: 'added'});
    expect(diff.lines[count - 1]).toMatchObject({kind: 'add', text: 'added'});
    expect(renderUnifiedDiff(diff).split('\n')).toHaveLength(count + 1);
    expect(reconstructAfter(null, diff)).toBe(after);
  });
  it('degrades to a valid full replacement when the work budget is exceeded', () => {
    const a = Array.from({length: 400}, (_, i) => 'A' + i).join('\n');
    const b = Array.from({length: 400}, (_, i) => 'B' + i).join('\n');
    const diff = lineDiff(a, b, {maxWork: 1000});
    expect(diff.complete).toBe(false);
    expect(diff.added).toBe(400);
    expect(diff.removed).toBe(400);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0].oldCount).toBe(400);
    expect(diff.hunks[0].newCount).toBe(400);
    // still reconstructs exactly
    expect(reconstructAfter(a, diff)).toBe(b);
    expect(reconstructBefore(b, diff)).toBe(a);
  });
});

describe('line-diff reconstruction (fuzz vs brute-force LCS)', () => {
  it('is optimal and reconstructs both directions for 300 random pairs', () => {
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
      const diff = lineDiff(a.join('\n'), b.join('\n'));
      const lcs = lcsLength(a, b);
      expect(diff.complete).toBe(true);
      expect(diff.added).toBe(m - lcs);
      expect(diff.removed).toBe(n - lcs);
      expect(reconstructAfter(a.join('\n'), diff)).toBe(b.join('\n'));
      expect(reconstructBefore(b.join('\n'), diff)).toBe(a.join('\n'));
    }
  });
});

describe('line-diff unified rendering', () => {
  it('renders hunk headers, +/- prefixes, and elision markers', () => {
    const lines = Array.from({length: 12}, (_, i) => 'l' + (i + 1));
    const before = lines.join('\n');
    const afterLines = [...lines];
    afterLines[2] = 'L3-NEW';
    afterLines[10] = 'L11-NEW';
    const after = afterLines.join('\n');
    const diff = lineDiff(before, after);
    const text = renderUnifiedDiff(diff);
    expect(text.split('\n')).toEqual([
      '@@ -1,6 +1,6 @@',
      ' l1',
      ' l2',
      '-l3',
      '+L3-NEW',
      ' l4',
      ' l5',
      ' l6',
      '...',
      '@@ -8,5 +8,5 @@',
      ' l8',
      ' l9',
      ' l10',
      '-l11',
      '+L11-NEW',
      ' l12',
    ]);
  });
  it('omits the count of one and keeps 0 counts explicit', () => {
    const diff = lineDiff('a\nb', null);
    expect(renderUnifiedDiff(diff)).toBe('@@ -1,2 +0,0 @@\n-a\n-b');
    expect(renderUnifiedDiff(lineDiff('', 'x'))).toBe('@@ -0,0 +1 @@\n+x');
    const midLines = Array.from({length: 10}, (_, i) => 'a' + (i + 1));
    const midAfter = [...midLines];
    midAfter.splice(3, 0, 'INSERT');
    const mid = lineDiff(midLines.join('\n'), midAfter.join('\n'), {context: 0});
    expect(renderUnifiedDiff(mid)).toBe('...\n@@ -3,0 +4 @@\n+INSERT\n...'); // context 0: no context lines, change-only hunk
    expect(renderUnifiedDiff(lineDiff('a\nb\nc', 'a\nb\nc\nd'))).toBe('@@ -1,3 +1,4 @@\n a\n b\n c\n+d');
  });
  it('marks leading and trailing elision on partial hunks', () => {
    const lines = Array.from({length: 10}, (_, i) => 'a' + (i + 1));
    const afterLines = [...lines];
    afterLines[4] = 'A5-NEW';
    const diff = lineDiff(lines.join('\n'), afterLines.join('\n'));
    const text = renderUnifiedDiff(diff);
    const linesOut = text.split('\n');
    expect(linesOut[0]).toBe('...');
    expect(linesOut[linesOut.length - 1]).toBe('...');
  });
});
