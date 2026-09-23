import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { MemoryError } from '@oripoto/memory-core';
import { agentId } from '@oripoto/memory-client';

const version = 'nebartva.request-authorization.v1';
const capability = { type: 'memory.access', payload: { resource: 'memory' }, scope: 'agent' } as const;
export interface NebartvaOptions {
  authorityUrl: string;
  serviceToken: string;
  validationToken: string;
  serviceId: string;
  timeoutMs: number;
}
const decisionSchema = z.strictObject({
  version: z.literal(version), allowed: z.boolean(), grant_id: z.string().min(1).max(128).optional(),
  scope: z.enum(['agent', 'session']).optional(), expires_at: z.number().int().nullable(),
  reason: z.string().min(1).max(128).optional(), correlation_id: z.string().max(128).optional(), retry: z.boolean(),
});
function singleHeader(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  if (values && (values.length !== 1 || !values[0] || values[0] !== values[0].trim())) throw new MemoryError('authentication', 'Invalid request authentication');
  return values?.[0];
}
function claims(compact: string): Record<string, unknown> {
  if (compact.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(compact)) throw new Error();
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(compact.split('.')[1]!, 'base64url')));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}
/** Identity is used only after the authority verifies both signatures and exact wire binding. */
export function createNebartva(options: NebartvaOptions) {
  const validationHash = createHash('sha256').update(options.validationToken).digest();
  return {
    async authenticate(request: IncomingMessage, body: Buffer): Promise<string> {
      const attestation = singleHeader(request, 'nebartva-request');
      if (!attestation) throw new MemoryError('authentication', 'Nebartva request attestation required');
      const headers: Record<string, string> = {};
      for (const name of ['content-type', 'idempotency-key']) { const value = singleHeader(request, name); if (value !== undefined) headers[name] = value; }
      const key = headers['idempotency-key'];
      const observed = {
        method: request.method, path_query: request.url, headers,
        body_sha256: createHash('sha256').update(body).digest('base64url'),
        ...(key ? { idempotency_key: key } : {}),
      };
      const discovery = isMcpDiscovery(request.method ?? '', (request.url ?? '').split('?')[0]!, body);
      let decision: z.output<typeof decisionSchema>;
      try {
        const response = await fetch(options.authorityUrl.replace(/\/$/, '') + (discovery ? '/v1/request-authenticate' : '/v1/request-authorize'), {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs),
          headers: { Authorization: `Bearer ${options.serviceToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(discovery
            ? { version: 'nebartva.request-authentication.v1', request_attestation: attestation, observed_request: observed }
            : { version, request_attestation: attestation, observed_request: observed, capability,
            operation: { ...(key ? { operation_id: key } : {}) } }),
        });
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(); }
        const chunks: Uint8Array[] = []; let length = 0;
        for await (const chunk of response.body) { length += chunk.length; if (length > 65536) throw new Error(); chunks.push(chunk); }
        const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (discovery) {
          if (raw.version !== 'nebartva.request-authentication.v1' || typeof raw.authenticated !== 'boolean' || typeof raw.retry !== 'boolean') throw new Error('invalid authentication');
          if (!raw.authenticated) throw new MemoryError('authentication', 'Invalid Nebartva request identity');
          if (raw.retry || raw.reason || !Number.isInteger(raw.expires_at) || raw.expires_at <= Date.now()/1000) throw new Error('invalid identity');
          return agentId.parse(raw.agent_id);
        }
        decision = decisionSchema.parse(raw);
        if (decision.allowed ? !decision.grant_id || decision.scope !== 'agent' || decision.reason !== undefined : decision.grant_id !== undefined || !decision.reason) throw new Error();
      } catch (error) { if (error instanceof MemoryError && error.code === 'authentication') throw error; throw new MemoryError('not_ready', 'Nebartva authority unavailable or invalid response'); }
      if (decision.retry || (decision.expires_at !== null && decision.expires_at <= Date.now()/1000)) throw new MemoryError('forbidden', 'Fresh Nebartva authorization required');
      if (!decision.allowed) throw new MemoryError('forbidden', 'Nebartva memory grant required');
      try {
        const outer = claims(attestation);
        if (outer.version !== 'nebartva.request-attestation.v1' || outer.aud !== options.serviceId || typeof outer.assertion !== 'string') throw new Error();
        const inner = claims(outer.assertion);
        if (inner.version !== 'nebartva.local-session.v1' || inner.aud !== 'nebartva-local-signer') throw new Error();
        const agent = agentId.parse(inner.agent_id);
        return agent;
      } catch { throw new MemoryError('authentication', 'Invalid memory agent identity'); }
    },
    validate(request: IncomingMessage, value: unknown) {
      const authorization = singleHeader(request, 'authorization') ?? '';
      const supplied = createHash('sha256').update(authorization.startsWith('Bearer ') ? authorization.slice(7) : '').digest();
      if (!timingSafeEqual(supplied, validationHash)) throw new MemoryError('authentication', 'Invalid callback credential');
      const option = z.strictObject({ scope: z.literal('agent'), standing: z.boolean(), ttl_seconds: z.number().int().min(1).max(31536000).optional() })
        .refine(v => v.standing ? v.ttl_seconds === undefined : v.ttl_seconds !== undefined);
      const input = z.strictObject({ agent_id: agentId, session_fingerprint: z.string().min(1), type: z.literal(capability.type), payload: z.strictObject({ resource: z.literal('memory') }), requested: option }).safeParse(value);
      if (!input.success) return { valid: false };
      return { valid: true, canonical_type: capability.type, canonical_payload: capability.payload,
        requested_option: input.data.requested, approval_options: [],
        display: { title: 'Shared agent memory', summary: 'Read own and explicitly selected other agents’ memories; write and delete only your own memories. Includes session ingestion and recall for dreaming.' } };
    },
  };
}

export function isMcpDiscovery(method: string, path: string, body: Uint8Array): boolean {
  if (method !== 'POST' || !['/mcp', '/mcp/'].includes(path)) return false;
  try {
    const rpc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    return rpc !== null && typeof rpc === 'object' && !Array.isArray(rpc) && rpc.jsonrpc === '2.0'
      && (['initialize', 'tools/list', 'skills/list', 'resources/list', 'ping', 'notifications/initialized'].includes(rpc.method)
        || (rpc.method === 'resources/read' && rpc.params !== null && typeof rpc.params === 'object'
          && (rpc.params as { uri?: unknown }).uri === 'skill://agent-memory/SKILL.md'))
      && Object.keys(rpc).every(key => ['jsonrpc', 'id', 'method', 'params'].includes(key))
      && (rpc.params === undefined || (rpc.params !== null && typeof rpc.params === 'object' && !Array.isArray(rpc.params)));
  } catch { return false; }
}
