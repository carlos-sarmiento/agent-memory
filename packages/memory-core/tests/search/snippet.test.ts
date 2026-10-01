import { expect, it } from 'vitest';
import { formatSearchSnippet } from '../../src/search/snippet.js';

it.each(['\n', '\r\n', ' \t\n'])('removes edge blank lines (%j) without changing interior Markdown', newline => {
  const text = '    code();  \n\n- A paragraph.';
  expect(formatSearchSnippet(newline.repeat(800) + text + '\n' + newline.repeat(800))).toBe(text);
});

it('preserves indentation and final Markdown hard-break spaces', () => {
  expect(formatSearchSnippet('\n\n    code();  \n\n')).toBe('    code();  ');
});

it('trims padding introduced by truncation while preserving the preview budget', () => {
  expect(formatSearchSnippet('x'.repeat(100) + '\n'.repeat(800) + 'tail')).toBe('x'.repeat(100));
  expect(formatSearchSnippet('\n'.repeat(800) + 'x'.repeat(900))).toBe('x'.repeat(700));
});

it('does not split Unicode surrogate pairs at the 700-character boundary', () => {
  expect(formatSearchSnippet('\n'.repeat(800) + 'x'.repeat(699) + '😀tail')).toBe('x'.repeat(699));
});
