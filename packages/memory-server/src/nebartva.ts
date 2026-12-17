import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  Authorizer, grantTablePolicy, isDiscovery, isResourceError, loadConfig, type Capability, type DiscoveryOptions,
  type GrantPolicy, type LoadConfigOptions, type ResourceConfig, type Transport,
} from '@oripoto/nebartva-resource';
import { NodeVerificationError, nodeCallbacks, verifyNodeRequest } from '@oripoto/nebartva-resource/node';
import { MemoryError } from '@oripoto/memory-core';
import { agentId } from '@oripoto/memory-client';

/**
 * Agent Memory's Nebartva integration on the shared @oripoto/nebartva-resource
 * package. The package parses the Nebartva config block, authorizes every request
 * online, classifies grant-free MCP discovery, and answers both grant
 * callbacks. Only the two capabilities, their grant table, and the mapping
 * onto Agent Memory's error envelope live here.
 */

/** The standard capability: own and selected memories, sessions, dreaming. */
export const memoryCapability: Capability = { type: 'memory.access', payload: { resource: 'memory' } };
/** The operator's protected personal namespace (`owner_namespace`). */
export const ownerCapability: Capability = { type: 'memory.owner', payload: { resource: 'owner' } };
/** `resources/list` is grant-free discovery here, in addition to the package's base methods. */
export const discoveryOptions: DiscoveryOptions = { extraMethods: ['resources/list'] };
/** Request bodies are buffered up to 2 MiB, as before. */
const BODY_LIMIT = 2 * 1024 * 1024;

/**
 * Both grants are agent-scoped, standing or finite up to one year, with no
 * approval alternatives. A grant-table row without a maximum offers no finite
 * grant, so the one-year maximum keeps finite grants available.
 */
const MAX_FINITE_TTL_SECONDS = 31_536_000;
const grant = (capability: Capability, title: string, summary: string): GrantPolicy =>
  ({ payload: capability.payload, title, summary, scopes: ['agent'], standing: true, maxTtlSeconds: MAX_FINITE_TTL_SECONDS });
export const memoryGrantPolicy = grantTablePolicy({
  [memoryCapability.type]: grant(memoryCapability, 'Shared agent memory',
    'Read own and explicitly selected other agents’ memories; write and delete only your own memories. Includes session ingestion and recall for dreaming.'),
  [ownerCapability.type]: grant(ownerCapability, 'Owner namespace',
    'Full access to the operator’s personal memory namespace: read, write, forget, and dream.'),
});

/** Load the Nebartva config block (token files are read once). Throws the package's `config_invalid`. */
export function loadNebartvaConfig(mapping: unknown, options?: LoadConfigOptions): ResourceConfig {
  return loadConfig(mapping, options);
}

/** Whether a buffered request is grant-free MCP discovery. */
export function isMemoryDiscovery(method: string, path: string, body: Uint8Array): boolean {
  return isDiscovery(method, path, body, discoveryOptions);
}

/** Map a package failure onto Agent Memory's `{error: {code, message, retryable}}` envelope. */
function memoryError(error: unknown): unknown {
  const failure = error instanceof NodeVerificationError ? error.error : error;
  if (!isResourceError(failure)) return error;
  switch (failure.status) {
    case 401: return new MemoryError('authentication', 'Nebartva request authentication failed');
    // nebartva-resource 1.4.0: MCP requires an agent identity, so a Nebartva
    // service identity there is refused outright. Telling it to request a grant
    // would be wrong: no grant makes MCP right for a service identity, and no
    // different URL gives it one.
    case 403: return failure.category === 'service_identity_http_only'
      ? new MemoryError('forbidden', 'MCP requires an agent identity; a Nebartva service identity cannot use it')
      : new MemoryError('forbidden', `Nebartva ${failure.capability?.type ?? memoryCapability.type} grant required`);
    case 413: return new MemoryError('too_large', 'Request exceeds 2 MiB');
    case 400: return new MemoryError('validation', 'Invalid request');
    default: return new MemoryError('not_ready', 'Nebartva authority unavailable or invalid response');
  }
}

export interface MemoryVerification {
  /** The authority's verified principal, which must also be a memory agent ID. */
  agent: string;
  /** The exact buffered body the decision was made on. */
  body: Buffer;
  /** Grant-free discovery (identity only). */
  discovery: boolean;
  /** This request's one decision authorized `memory.owner`. */
  ownerGranted: boolean;
}

export interface NebartvaOptions {
  /**
   * The authority transport. Production leaves it unset: the package's
   * default trusts only its pinned Mozilla roots (plus `ca_file`) over HTTPS.
   * Tests inject one to reach a loopback authority.
   */
  transport?: Transport;
}

export function createNebartva(config: ResourceConfig, options: NebartvaOptions = {}) {
  const authorizer = new Authorizer(config, {
    defaultCapability: memoryCapability,
    ...(options.transport ? { transport: options.transport } : {}),
  });
  const callbacks = nodeCallbacks(config, { validation: memoryGrantPolicy });
  return {
    /** Serve `/.well-known/nebartva/validate` and `/revocations`; false for any other path. */
    callbacks(request: IncomingMessage, response: ServerResponse): Promise<boolean> { return callbacks(request, response); },
    /**
     * Make the request's single Nebartva decision. Requests that target the
     * owner namespace (classified from the body before the decision) ask for
     * `memory.owner`; discovery only authenticates; everything else asks for
     * `memory.access`. A second decision on the same attestation would be a
     * replay conflict, so this is called exactly once per request.
     */
    async verify(request: IncomingMessage, targetsOwner: (body: Buffer) => boolean): Promise<MemoryVerification> {
      try {
        const { verified, body } = await verifyNodeRequest(authorizer, request, {
          bodyLimit: BODY_LIMIT,
          verify: { discoveryOptions },
          resolve: ({ facts, path }) => {
            const bytes = facts.body ?? new Uint8Array(0);
            if (isDiscovery(facts.method, path, bytes, discoveryOptions)) return undefined;
            return targetsOwner(Buffer.from(bytes)) ? { capability: ownerCapability } : undefined;
          },
        });
        const agent = agentId.safeParse(verified.agentId);
        if (!agent.success) throw new MemoryError('authentication', 'Invalid memory agent identity');
        return {
          agent: agent.data,
          body: Buffer.from(body ?? new Uint8Array(0)),
          discovery: verified.kind === 'authentication',
          ownerGranted: verified.kind === 'authorization' && verified.capability.type === ownerCapability.type,
        };
      } catch (error) { throw memoryError(error); }
    },
  };
}
