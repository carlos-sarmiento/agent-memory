import { describe, it, expect } from 'vitest';
import { chunkMarkdown, remapChunkLines } from './chunking.js';
import { stripMemoryAnnotationCarriers } from './curated-annotations.js';
import { expectDefined } from '../normalization/expect.js';
describe('ported memory chunking', () => {


  it("chunks mixed text and preserves surrogate pairs", () => {
    const mixed = Array.from(
      { length: 30 },
      (_, index) => `Line ${index}: 这是中英文混合的测试内容 with English`,
    ).join("\n");
    const mixedChunks = chunkMarkdown(mixed, { tokens: 50, overlap: 0 });
    expect(mixedChunks.length).toBeGreaterThan(1);
    expect(mixedChunks.map((chunk) => chunk.text).join("\n")).toContain("Line 29");

    const surrogateChar = "\u{20000}";
    const surrogateChunks = chunkMarkdown(surrogateChar.repeat(120), {
      tokens: 31,
      overlap: 0,
    });
    for (const chunk of surrogateChunks) {
      expect(() => encodeURIComponent(chunk.text)).not.toThrow();
    }
  });


  it("preserves a surrogate pair at the coarse split boundary", () => {
    const text = `${"a".repeat(39)}🌸${"b".repeat(39)}`;

    const chunks = chunkMarkdown(text, { tokens: 10, overlap: 0 });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
    for (const chunk of chunks) {
      expect(() => encodeURIComponent(chunk.text)).not.toThrow();
    }
  });


  it("chunks top-level curated entries without carrying neighboring bullets", () => {
    const text = [
      "# Curated memory",
      "",
      "- Alpha entry",
      "  alpha continuation",
      "- Beta entry",
      "  beta continuation",
      "- Global entry",
    ].join("\n");

    const chunks = chunkMarkdown(text, { tokens: 400, overlap: 40, perEntry: true });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "# Curated memory\n",
      "- Alpha entry\n  alpha continuation",
      "- Beta entry\n  beta continuation",
      "- Global entry",
    ]);
    expect(chunks.map((chunk) => [chunk.startLine, chunk.endLine])).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 7],
    ]);
    expect(chunks.map((chunk) => [chunk.entryStartLine, chunk.entryEndLine])).toEqual([
      [undefined, undefined],
      [3, 4],
      [5, 6],
      [7, 7],
    ]);
  });


  it("strips recall annotation carriers while preserving source line positions", () => {
    const text = [
      "- Keep the gateway local. <!-- trigger: gateway setup --> <!-- importance: 9 -->",
      "  <!-- project: github.com/openclaw/openclaw -->",
      "  Keep this ordinary <!-- note: visible --> comment.",
    ].join("\n");

    const stripped = stripMemoryAnnotationCarriers(text);

    expect(stripped).toBe(
      [
        "- Keep the gateway local.",
        "",
        "  Keep this ordinary <!-- note: visible --> comment.",
      ].join("\n"),
    );
    expect(stripped.split("\n")).toHaveLength(text.split("\n").length);
  });


  it("keeps promotion headings and markers out of neighboring entries", () => {
    const text = [
      "- Alpha entry <!-- project: github.com/acme/alpha -->",
      "### Project: github.com/acme/beta",
      "",
      "<!-- openclaw-memory-promotion:memory:beta -->",
      "- Beta entry <!-- project: github.com/acme/beta -->",
    ].join("\n");

    const chunks = chunkMarkdown(text, { tokens: 400, overlap: 40, perEntry: true });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "- Alpha entry <!-- project: github.com/acme/alpha -->",
      "### Project: github.com/acme/beta\n\n<!-- openclaw-memory-promotion:memory:beta -->",
      "- Beta entry <!-- project: github.com/acme/beta -->",
    ]);
    expect(chunks.map((chunk) => [chunk.entryStartLine, chunk.entryEndLine])).toEqual([
      [1, 1],
      [undefined, undefined],
      [5, 5],
    ]);
  });


  it("remaps chunk lines using JSONL source line maps", () => {
    const lineMap = [4, 6, 7, 10, 13];
    const chunks = chunkMarkdown(
      "User: Hello\nAssistant: Hi\nUser: Question\nAssistant: Answer\nUser: Thanks",
      { tokens: 400, overlap: 0 },
    );

    remapChunkLines(chunks, lineMap);

    expect(expectDefined(chunks[0], "chunks[0] test invariant").startLine).toBe(4);
    expect(
      expectDefined(chunks[chunks.length - 1], "chunks[chunks.length - 1] test invariant").endLine,
    ).toBe(13);
  });
});
