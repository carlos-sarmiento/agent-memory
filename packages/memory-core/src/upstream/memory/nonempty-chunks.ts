import type { MemoryChunk } from '../host/chunking.js';
type MemoryEmbeddingChunk = Pick<MemoryChunk, 'text' | 'embeddingInput'>;
export function filterNonEmptyMemoryChunks<T extends MemoryEmbeddingChunk>(chunks: T[]): T[] {
  return chunks.filter((chunk) => chunk.text.trim().length > 0);
}
