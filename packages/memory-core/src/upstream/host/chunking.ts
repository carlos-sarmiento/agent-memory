import { hashText } from './hash.js';
import { buildTextEmbeddingInput, type EmbeddingInput } from './embedding-inputs.js';
import type { MemoryEntryProvenance } from './types.js';
import { CHARS_PER_TOKEN_ESTIMATE, estimateStringChars } from '../normalization/cjk-chars.js';
import { truncateUtf16Safe } from '../normalization/utf16-slice.js';


export type MemoryChunk = {
  startLine: number;
  endLine: number;
  entryStartLine?: number;
  entryEndLine?: number;
  text: string;
  hash: string;
  embeddingInput?: EmbeddingInput;
  provenance?: MemoryEntryProvenance;
};


// Persisted with index metadata so boundary changes rebuild unchanged files.
export const MEMORY_CHUNKING_VERSION = 3;


export type CuratedMarkdownEntry = {
  startLine: number;
  endLine: number;
  text: string;
  kind: "entry" | "section";
};


export function splitCuratedMarkdownEntries(content: string): CuratedMarkdownEntry[] {
  const lines = content.split("\n");
  const entries: CuratedMarkdownEntry[] = [];
  let startIndex = 0;
  let kind: CuratedMarkdownEntry["kind"] = lines[0]?.startsWith("- ") ? "entry" : "section";
  const flush = (endIndex: number) => {
    if (endIndex < startIndex) {
      return;
    }
    entries.push({
      startLine: startIndex + 1,
      endLine: endIndex + 1,
      text: lines.slice(startIndex, endIndex + 1).join("\n"),
      kind,
    });
  };
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const nextKind = line.startsWith("- ")
      ? "entry"
      : /^#{1,6}(?:\s|$)/u.test(line)
        ? "section"
        : undefined;
    if (!nextKind) {
      continue;
    }
    flush(index - 1);
    startIndex = index;
    kind = nextKind;
  }
  flush(lines.length - 1);
  return entries;
}


export function chunkMarkdown(
  content: string,
  chunking: { tokens: number; overlap: number; perEntry?: boolean },
): MemoryChunk[] {
  const lines = content.split("\n");
  if (lines.length === 0) {
    return [];
  }
  const maxChars = Math.max(32, chunking.tokens * CHARS_PER_TOKEN_ESTIMATE);
  const overlapChars = Math.max(0, chunking.overlap * CHARS_PER_TOKEN_ESTIMATE);
  const chunks: MemoryChunk[] = [];

  let current: Array<{ line: string; lineNo: number }> = [];
  let currentChars = 0;
  let entryStartLine: number | undefined;
  let entryFirstChunk = 0;
  const curatedEntryStarts = chunking.perEntry
    ? new Map(splitCuratedMarkdownEntries(content).map((entry) => [entry.startLine, entry]))
    : undefined;

  const flush = () => {
    if (current.length === 0) {
      return;
    }
    const firstEntry = current[0];
    const lastEntry = current[current.length - 1];
    if (!firstEntry || !lastEntry) {
      return;
    }
    const text = current.map((entry) => entry.line).join("\n");
    const startLine = firstEntry.lineNo;
    const endLine = lastEntry.lineNo;
    chunks.push({
      startLine,
      endLine,
      text,
      hash: hashText(text),
      embeddingInput: buildTextEmbeddingInput(text),
    });
  };

  const carryOverlap = () => {
    if (overlapChars <= 0 || current.length === 0) {
      current = [];
      currentChars = 0;
      return;
    }
    let acc = 0;
    const kept: Array<{ line: string; lineNo: number }> = [];
    for (let i = current.length - 1; i >= 0; i -= 1) {
      const entry = current[i];
      if (!entry) {
        continue;
      }
      acc += estimateStringChars(entry.line) + 1;
      kept.unshift(entry);
      if (acc >= overlapChars) {
        break;
      }
    }
    current = kept;
    currentChars = acc;
  };

  const finishEntry = (entryEndLine: number) => {
    if (entryStartLine === undefined) {
      return;
    }
    // Every size fragment remains part of the same curated entry and inherits
    // its full annotation span; dropping scope on later fragments can leak them.
    for (const chunk of chunks.slice(entryFirstChunk)) {
      chunk.entryStartLine = entryStartLine;
      chunk.entryEndLine = entryEndLine;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const lineNo = i + 1;
    const curatedEntry = curatedEntryStarts?.get(lineNo);
    if (curatedEntry) {
      if (current.length > 0) {
        flush();
      }
      finishEntry(lineNo - 1);
      current = [];
      currentChars = 0;
      entryStartLine = curatedEntry.kind === "entry" ? lineNo : undefined;
      entryFirstChunk = chunks.length;
    }
    const segments: string[] = [];
    if (line.length === 0) {
      segments.push("");
    } else {
      // First pass: slice at maxChars (preserves original behaviour for Latin).
      // Second pass: if a segment's *weighted* size still exceeds the budget
      // (happens for CJK-heavy text where 1 char ≈ 1 token), re-split it at
      // chunking.tokens so the chunk stays within the token budget.
      for (let start = 0; start < line.length;) {
        const coarse = truncateUtf16Safe(line.slice(start), maxChars);
        if (estimateStringChars(coarse) > maxChars) {
          const fineStep = Math.max(1, chunking.tokens);
          for (let j = 0; j < coarse.length;) {
            let end = Math.min(j + fineStep, coarse.length);
            const lastCodeUnit = coarse.charCodeAt(end - 1);
            if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff && end < coarse.length) {
              end += 1;
            }
            segments.push(coarse.slice(j, end));
            j = end;
          }
        } else {
          segments.push(coarse);
        }
        start += coarse.length;
      }
    }
    for (const segment of segments) {
      const lineSize = estimateStringChars(segment) + 1;
      if (currentChars + lineSize > maxChars && current.length > 0) {
        flush();
        carryOverlap();
      }
      current.push({ line: segment, lineNo });
      currentChars += lineSize;
    }
  }
  flush();
  finishEntry(lines.length);
  return chunks;
}


/**
 * Remap chunk startLine/endLine from content-relative positions to original
 * source file positions using a lineMap.  Each entry in lineMap gives the
 * 1-indexed source line for the corresponding 0-indexed content line.
 *
 * This is used for session JSONL files where buildSessionEntry() flattens
 * messages into a plain-text string before chunking.  Without remapping the
 * stored line numbers would reference positions in the flattened text rather
 * than the original JSONL file.
 */
export function remapChunkLines(chunks: MemoryChunk[], lineMap: number[] | undefined): void {
  if (!lineMap || lineMap.length === 0) {
    return;
  }
  for (const chunk of chunks) {
    // startLine/endLine are 1-indexed; lineMap is 0-indexed by content line
    chunk.startLine = lineMap[chunk.startLine - 1] ?? chunk.startLine;
    chunk.endLine = lineMap[chunk.endLine - 1] ?? chunk.endLine;
  }
}


export function parseEmbedding(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as number[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}


export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0) {
    return 0;
  }
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
