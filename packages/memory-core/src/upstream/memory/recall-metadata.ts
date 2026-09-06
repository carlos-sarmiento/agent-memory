import type { MemoryChunk } from '../host/chunking.js';
import { extractProjectKeysFromCuratedEntry, INVALID_PROJECT_ANNOTATION_KEY } from '../host/curated-annotations.js';
type IndexedMemoryChunk = { importance: number | null; triggers: string | null; projectKey: string | null };
export function resolveChunkRecallMetadata(params: {
  curatedRoot: boolean;
  projectScopeEligible: boolean;
  sourceLines: string[];
  chunk: MemoryChunk;
}): Pick<IndexedMemoryChunk, "importance" | "triggers" | "projectKey"> {
  if (!params.curatedRoot && !params.projectScopeEligible) {
    return { importance: null, triggers: null, projectKey: null };
  }

  const phrases = new Set<string>();
  let importance: number | null = null;
  const annotationStartLine = params.chunk.entryStartLine ?? params.chunk.startLine;
  const annotationEndLine = params.chunk.entryEndLine ?? params.chunk.endLine;
  const annotationLines = params.sourceLines.slice(annotationStartLine - 1, annotationEndLine);
  const projectAnnotations = params.projectScopeEligible
    ? extractProjectKeysFromCuratedEntry(annotationLines.join("\n"))
    : { annotated: false, valid: true, keys: [] };
  for (const line of params.curatedRoot ? annotationLines : []) {
    const annotationSuffix = line.match(
      /(?:\s*<!--\s*(?:trigger|importance|project)\s*:[\s\S]*?-->\s*)+$/iu,
    )?.[0];
    if (!annotationSuffix) {
      continue;
    }
    for (const match of annotationSuffix.matchAll(
      /<!--\s*(trigger|importance|project)\s*:\s*([\s\S]*?)\s*-->/giu,
    )) {
      const kind = match[1]?.toLowerCase();
      const value = match[2]?.trim() ?? "";
      if (kind === "trigger") {
        for (const phrase of value.split(/[,;]/u).map((entry) => entry.trim())) {
          if (phrase) {
            phrases.add(phrase);
          }
        }
        continue;
      }
      if (kind === "importance" && /^\d+$/u.test(value)) {
        const parsed = Number.parseInt(value, 10);
        if (parsed >= 1 && parsed <= 10) {
          importance = Math.max(importance ?? parsed, parsed);
        }
      }
    }
  }

  // Missing annotations intentionally stay NULL: pre-annotation indexes keep
  // neutral ranking and never become trigger candidates after a reindex.
  return {
    importance,
    triggers: phrases.size > 0 ? [...phrases].join("; ") : null,
    // Invalid annotations remain scoped but unsatisfiable; treating them as NULL
    // would make malformed project memory global and leak it into every project.
    projectKey:
      projectAnnotations.annotated && !projectAnnotations.valid
        ? INVALID_PROJECT_ANNOTATION_KEY
        : projectAnnotations.keys.length > 0
          ? projectAnnotations.keys.join("; ")
          : null,
  };
}
