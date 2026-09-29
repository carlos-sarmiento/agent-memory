import { z } from 'zod';
import * as api from './schema.js';

/** Export the same strict wire schemas used by the client and public listener. */
export function memoryOpenApi() {
  const schemas: Record<string, unknown> = {};
  const paths: Record<string, unknown> = {};
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const content = (name: string) => ({ 'application/json': { schema: ref(name) } });
  const addSchema = (name: string, schema: z.ZodType, io: 'input' | 'output' = 'output') => {
    schemas[name] = z.toJSONSchema(schema, { io });
  };
  addSchema('Error', api.errorResponse);
  function route(path: string, method: 'get' | 'post', name: string, response: z.ZodType, input?: z.ZodType, idempotency = false, description?: string, query?: { name: string; schema: z.ZodType; description: string }) {
    addSchema(`${name}Response`, response);
    if (input) addSchema(`${name}Request`, input, 'input');
    const parameters: unknown[] = [];
    if (path.includes('{session_id}')) parameters.push({ name: 'session_id', in: 'path', required: true, description: 'URL-encoded opaque agent-runtime session identity.', schema: z.toJSONSchema(api.sessionId) });
    if (query) parameters.push({ name: query.name, in: 'query', required: false, description: query.description, schema: z.toJSONSchema(query.schema) });
    if (idempotency) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 256 } });
    paths[path] = {
      ...paths[path] as object,
      [method]: {
        operationId: name, ...(description ? { description } : {}),
        security: [{ AgentBearer: [] }], ...(parameters.length ? { parameters } : {}),
        ...(input ? { requestBody: { required: true, content: content(`${name}Request`) } } : {}),
        responses: {
          '200': { description: 'Successful operation.', content: content(`${name}Response`) },
          ...Object.fromEntries([400, 401, 403, 404, 409, 413, 429, 500, 503].map(status => [String(status), { description: 'Structured memory service error; inspect error.code and retryable.', content: content('Error') }])),
        },
      },
    };
  }
  route('/v1/identity', 'get', 'identity', api.identityResponse);
  route('/v1/agents', 'get', 'agents', api.agentsResponse);
  route('/v1/context', 'get', 'context', api.contextResponse, undefined, false, 'Bounded curated and recent context for the authenticated agent by default. Set agent=carlos to read the protected carlos namespace with a read grant.', { name: 'agent', schema: api.agentId, description: 'Target agent namespace. Only self or a granted carlos read is accepted.' });
  route('/v1/status', 'get', 'status', api.statusResponse);
  route('/v1/search', 'post', 'search', api.searchResponse, api.searchRequest, true, 'Reads default to self; explicit all/named agents are globally readable. Tags are AND filters. Idempotency deduplicates returned self-recall effects while retrieval stays fresh.');
  route('/v1/get', 'post', 'get', api.getResponse, api.getRequest);
  route('/v1/write', 'post', 'write', api.writeResponse, api.writeRequest, true, 'Self-only durable Markdown mutation. Creates omit revision; append/replace require a target and expected_revision. Content is at most 256 KiB and the resulting file at most 1 MiB. Explicit create paths are MEMORY.md or date-only daily notes.');
  route('/v1/delete', 'post', 'delete', api.deleteResponse, api.deleteRequest, true);
  route('/v1/dream', 'post', 'dream', api.dreamResponse, api.dreamRequest, true, 'Enqueues a manual dream (offline consolidation) for the authenticated agent namespace, or the protected carlos namespace with a dream grant. Returns the shared admin job id.');
  route('/v1/sessions/{session_id}/flush', 'get', 'flushCheckpoint', api.flushCheckpointResponse, undefined, false, 'Internal self-only lifecycle checkpoint, initially -1. daily_path uses the agent timezone.');
  route('/v1/sessions/flush', 'post', 'saveFlushCheckpoint', api.flushCheckpointResponse, api.flushCheckpointRequest, false, 'Internal self-only lifecycle surface. Advance monotonically only after successful pre-compaction saving. Independent of transcript history.');
  for (const path of ['/health', '/ready']) paths[path] = { get: { operationId: path.slice(1), security: [], responses: {
    '200': { description: 'Service status without note content.', content: { 'application/json': { schema: { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'], additionalProperties: false } } } },
    ...(path === '/ready' ? { '503': { description: 'Startup or shutdown is in progress.' } } : {}),
  } } };
  return {
    openapi: '3.1.0',
    info: { title: 'Shared Memory Agent API', version: '1', description: 'External Markdown-owned memory for named harness agents. Agent bearer tokens bind writes and default reads to one agent. Admin operations use a separate listener and credential.' },
    paths,
    components: { securitySchemes: { AgentBearer: { type: 'http', scheme: 'bearer' } }, schemas },
  };
}
