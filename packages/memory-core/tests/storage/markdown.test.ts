import { describe, it, expect } from 'vitest';
import { decodeRecord, encodeRecord, normalizeTags, parseMarkdown, renderMarkdown } from '../../src/storage/markdown.js';

describe('canonical Markdown codecs (synthetic service fixtures)', () => {
  it('round-trips nested upstream keyed state including Markdown fence strings', () => {
    const state = { recallCount: 3, queryHashes: ['a', 'b'], snippet: '```json\nexample\n````', value: null, nested: { score: 0.75 } };
    const bytes = encodeRecord('iris', 'short-term-recall', 'memory/a.md#L1', state);
    expect(decodeRecord(bytes)).toEqual({ agent: 'iris', namespace: 'short-term-recall', key: 'memory/a.md#L1', value: state });
    expect(bytes).toMatch(/`````json/);
    expect(bytes.endsWith('\n')).toBe(true);
  });
  it('keeps physical line offsets after hiding frontmatter from algorithms', () => {
    const text = renderMarkdown({ agent_id: 'iris', tags: ['project:atlas'] }, '# Decision\nChoose SQLite.\n');
    const parsed = parseMarkdown(text);
    expect(parsed.parserView.split('\n').indexOf('Choose SQLite.')).toBe(text.split('\n').indexOf('Choose SQLite.'));
    expect(parsed.parserView).not.toContain('project:atlas');
    expect(parsed.body).toBe('# Decision\nChoose SQLite.\n');
  });
  it('normalizes tags by Unicode code point and rejects malformed values', () => {
    expect(normalizeTags([' Project:ATLAS ', 'project:atlas', 'Cafe\u0301'])).toEqual(['café', 'project:atlas']);
    expect(normalizeTags(['\u{10000}', '\ue000'])).toEqual(['\ue000', '\u{10000}']);
    for (const value of [[1], [''], ['x\nq'], ['x'.repeat(65)], Array(33).fill('x')]) expect(() => normalizeTags(value)).toThrow();
  });
  it('rejects ambiguous YAML and corrupt machine records', () => {
    for (const text of ['---\na: 1\na: 2\n---\nbody', '---\na: &x [1]\nb: *x\n---\nbody', '---\na: 1']) expect(() => parseMarkdown(text)).toThrow();
    expect(() => decodeRecord('ordinary Markdown')).toThrow('header');
  });
});
