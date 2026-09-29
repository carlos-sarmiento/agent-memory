import { MemoryError } from '@oripoto/memory-core';

/** Agent namespace that holds the operator's personal memory. */
export const CARLOS_AGENT_ID = 'carlos';

/**
 * Pure scope transform for the protected carlos bucket.
 *
 * When an unauthorized caller names the carlos agent explicitly, the call is
 * rejected with a forbidden MemoryError. When an unauthorized caller uses the
 * "all" scope, it is narrowed to the registered agents minus carlos; if that
 * leaves nothing, the request fails closed rather than widening its scope. Authorized callers and scopes that do not touch
 * carlos pass through unchanged.
 *
 * Authorization itself is performed separately by the route layer via
 * Nebartva grants; this helper only shapes the scope once the boolean is
 * known.
 */
export function scopeForCarlos(
  agents: 'self' | 'all' | string[] | undefined,
  registered: readonly string[],
  authorized: boolean,
): 'self' | 'all' | string[] | undefined {
  if (!authorized) {
    if (Array.isArray(agents) && agents.includes(CARLOS_AGENT_ID)) {
      throw new MemoryError('forbidden', 'Reading the carlos namespace requires an explicit read grant');
    }
    if (agents === 'all') {
      const narrowed = registered.filter((agent) => agent !== CARLOS_AGENT_ID);
      if (narrowed.length === 0) throw new MemoryError('forbidden', 'No non-Carlos agent scope available');
      return narrowed;
    }
  }
  return agents;
}

/**
 * Pure assertion for writes to the carlos bucket.
 *
 * Regardless of caller identity, a write to carlos is only permitted when it
 * is a create operation with no explicit path and no explicit id — the shape
 * the existing note validation materializes as a service-named fact note under
 * memory/. Any replace, append, or create with an explicit target is rejected.
 *
 * Authorization of the caller itself is performed separately by the route
 * layer via Nebartva grants; this helper only enforces the write-shape rule
 * once the route has already established that the caller may touch carlos.
 */
export function assertCarlosFactWrite(
  request: { operation: 'create' | 'replace' | 'append'; path?: string; id?: string },
): void {
  if (request.operation !== 'create' || request.path !== undefined || request.id !== undefined) {
    throw new MemoryError('forbidden', 'Carlos writes are limited to fact-note creates without an explicit target');
  }
}
