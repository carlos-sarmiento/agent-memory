import { MemoryError } from '@oripoto/memory-core';

/**
 * Default name of the protected namespace that holds the operator's personal
 * memory. Configure another with `owner_namespace`.
 */
export const DEFAULT_OWNER_NAMESPACE = 'owner';

/**
 * Pure scope transform for the protected owner namespace.
 *
 * When an unauthorized caller names the owner agent explicitly, the call is
 * rejected with a forbidden MemoryError. When an unauthorized caller uses the
 * "all" scope, it is narrowed to the registered agents minus owner; if that
 * leaves nothing, the request fails closed rather than widening its scope. Authorized callers and scopes that do not touch
 * owner pass through unchanged.
 *
 * Authorization itself is performed separately by the route layer via
 * Nebartva grants; this helper only shapes the scope once the boolean is
 * known.
 */
export function scopeForOwner(
  agents: 'self' | 'all' | string[] | undefined,
  registered: readonly string[],
  authorized: boolean,
  owner: string = DEFAULT_OWNER_NAMESPACE,
): 'self' | 'all' | string[] | undefined {
  if (!authorized) {
    if (Array.isArray(agents) && agents.includes(owner)) {
      throw new MemoryError('forbidden', 'Reading the owner namespace requires an explicit read grant');
    }
    if (agents === 'all') {
      const narrowed = registered.filter((agent) => agent !== owner);
      if (narrowed.length === 0) throw new MemoryError('forbidden', 'No non-owner agent scope available');
      return narrowed;
    }
  }
  return agents;
}

/**
 * Pure assertion for writes to the owner namespace.
 *
 * Regardless of caller identity, a write to owner is only permitted when it
 * is a create operation with no explicit path and no explicit id — the shape
 * the existing note validation materializes as a service-named fact note under
 * memory/. Any replace, append, or create with an explicit target is rejected.
 *
 * Authorization of the caller itself is performed separately by the route
 * layer via Nebartva grants; this helper only enforces the write-shape rule
 * once the route has already established that the caller may touch owner.
 */
export function assertOwnerFactWrite(
  request: { operation: 'create' | 'replace' | 'append'; path?: string; id?: string },
): void {
  if (request.operation !== 'create' || request.path !== undefined || request.id !== undefined) {
    throw new MemoryError('forbidden', 'Owner namespace writes are limited to fact-note creates without an explicit target');
  }
}



/**
 * Classifies an unauthenticated request before its single Nebartva decision.
 *
 * Nebartva records one decision per request attestation, so a request cannot
 * be authorized for memory.access and then again for memory.owner. Requests
 * that target the owner namespace are authorized once with memory.owner.
 * The result only selects which capability to ask for; the authority still
 * verifies the attestation, and the routes still enforce every owner rule.
 */
export function requestTargetsOwner(method: string, pathname: string, searchParams: URLSearchParams, raw: Buffer, owner: string = DEFAULT_OWNER_NAMESPACE): boolean {
  const namesOwner = (value: unknown): boolean => value === owner || (Array.isArray(value) && value.includes(owner));
  if (method === 'GET') return pathname === '/v1/context' && searchParams.get('agent') === owner;
  if (method !== 'POST' || !raw.length) return false;
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { return false; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  if (pathname === '/v1/search') return namesOwner(input.agents);
  if (['/v1/get', '/v1/write', '/v1/delete', '/v1/dream'].includes(pathname)) return input.agent === owner;
  if (pathname !== '/mcp' && pathname !== '/mcp/') return false;
  if (input.method !== 'tools/call' || !input.params || typeof input.params !== 'object') return false;
  const args = (input.params as { arguments?: unknown }).arguments;
  if (!args || typeof args !== 'object') return false;
  return namesOwner((args as Record<string, unknown>).agent) || namesOwner((args as Record<string, unknown>).agents);
}
