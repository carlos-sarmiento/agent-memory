import { listMemoryEntryOrigins, recordMemoryEntryOrigins, deleteMemoryEntryOrigins } from "../../dreaming/origins.js";
export function reserveMemoryEntryOrigins(params: {
  agentIds: readonly string[];
  previousMemory: string;
  operations: readonly {
    candidateKey: string;
    action: "added" | "merged" | "superseded";
    priorEntries: readonly string[];
  }[];
}): () => void {
  const previousLines = params.previousMemory.replace(/\r\n/gu, "\n").split("\n");
  const operationParents = params.operations.map((operation) => {
    const parentKeys = new Set([operation.candidateKey]);
    for (const entry of operation.priorEntries) {
      const entryIndex = previousLines.findIndex((line) => line.trim() === entry);
      const marker = previousLines[entryIndex - 1]?.trim();
      const parentKey = /^<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->$/u
        .exec(marker ?? "")?.[1]
        ?.trim();
      if (parentKey) {
        parentKeys.add(parentKey);
      }
    }
    return { operation, parentKeys };
  });
  const affectedKeys = [...new Set(operationParents.flatMap(({ parentKeys }) => [...parentKeys]))];
  const reservations: Array<Parameters<typeof deleteMemoryEntryOrigins>[0]> = [];
  const rollback = () => {
    for (const reservation of reservations.toReversed()) {
      deleteMemoryEntryOrigins(reservation);
    }
  };
  try {
    for (const agentId of [...new Set(params.agentIds)].toSorted()) {
      const origins = listMemoryEntryOrigins({ agentId, entryKeys: affectedKeys });
      for (const { operation, parentKeys } of operationParents) {
        const added = recordMemoryEntryOrigins({
          agentId,
          origins: origins.filter((origin) => parentKeys.has(origin.entryKey)),
          entryKey: operation.candidateKey,
        });
        if (added.length > 0) {
          reservations.push({
            agentId,
            entryKeys: [operation.candidateKey],
            sessionIds: added.map((origin) => origin.sessionId),
          });
        }
      }
    }
  } catch (error) {
    rollback();
    throw error;
  }
  return rollback;
}
