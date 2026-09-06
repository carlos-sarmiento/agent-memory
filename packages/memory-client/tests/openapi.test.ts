import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { memoryOpenApi } from '../src/openapi.js';

it('keeps the committed OpenAPI export in sync with shared wire schemas and separate lifecycle routes', async () => {
  const exported = JSON.parse(await readFile(new URL('../../../api/openapi.json', import.meta.url), 'utf8'));
  expect(exported).toEqual(memoryOpenApi());
  const operations = Object.entries(exported.paths).flatMap(([path, methods]) => Object.values(methods as Record<string, {operationId:string;security:unknown;parameters?:Array<{name:string;required:boolean}>}>).map(operation => ({path,...operation})));
  expect(new Set(operations.map(operation => operation.operationId)).size).toBe(14);
  for (const operation of operations) {
    expect(operation.security).toEqual(operation.path.startsWith('/v1/') ? [{AgentBearer:[]}] : []);
    if (['write','delete','search'].includes(operation.operationId)) expect(operation.parameters).toContainEqual(expect.objectContaining({name:'Idempotency-Key',required:true}));
  }
  expect(exported.components.schemas.sessionEventsRequest.additionalProperties).toBe(false);
  expect(exported.components.schemas.sessionEventsRequest.properties.events.maxItems).toBe(100);
  expect(exported.paths['/v1/sessions/flush'].post.description).toContain('Independent of export cursor');
});
