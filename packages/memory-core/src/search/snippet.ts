import { truncateUtf16Safe } from '../upstream/normalization/utf16-slice.js';

function stripBlankLinePadding(text: string): string {
  // Do not trim indentation, Markdown hard breaks, or interior blank lines.
  return text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/gu, '');
}

/** Same 700-character preview budget as retrieval, applied to useful text. */
export function formatSearchSnippet(text: string): string {
  const preview = truncateUtf16Safe(stripBlankLinePadding(text), 700);
  // A clipped preview may itself end inside a run of blank lines.
  return stripBlankLinePadding(preview);
}
