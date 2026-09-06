import { z } from 'zod';
export const API_VERSION = 1;
export const agentId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const revision = z.string().regex(/^[a-f0-9]{64}$/);
const codePointString = (max: number) => z.string().trim().refine(value => Array.from(value).length > 0 && Array.from(value).length <= max, `must contain 1–${max} code points`);
export const tags = z.array(z.string()).max(32);
export const scope = z.union([z.literal('self'), z.literal('all'), z.array(agentId).min(1).max(100)]);
export const searchRequest = z.strictObject({ query: codePointString(4096), agents: scope.optional(), tags: tags.optional(), limit: z.number().int().min(1).max(50).default(6), min_score: z.number().min(0).max(1).default(0.35) });
export const getRequest = z.strictObject({ path: z.string().min(1), agent: agentId.optional(), from: z.number().int().min(1).default(1), lines: z.number().int().min(1).max(500).default(100), revision: revision.optional() });
export const writeRequest = z.strictObject({ operation: z.enum(['create', 'replace', 'append']), path: z.string().min(1).optional(), id: z.string().uuid().optional(), content: z.string(), tags: tags.optional(), expected_revision: revision.optional() }).superRefine((value, ctx) => {
  if (value.path !== undefined && value.id !== undefined) ctx.addIssue({ code: 'custom', message: 'Use path or id, not both' });
  if (value.operation === 'create' && (value.id !== undefined || value.expected_revision !== undefined)) ctx.addIssue({ code: 'custom', message: 'Create does not accept id or expected_revision' });
  if (value.operation !== 'create' && ((value.path === undefined && value.id === undefined) || value.expected_revision === undefined)) ctx.addIssue({ code: 'custom', message: 'Updates require a target and expected_revision' });
  if (value.operation !== 'replace' && value.content.length === 0) ctx.addIssue({ code: 'custom', message: 'Create and append require content' });
});
export const deleteRequest = z.strictObject({ path: z.string().min(1), expected_revision: revision });
export const match = z.strictObject({ agent_id: agentId, path: z.string(), id: z.string().uuid(), revision, start_line: z.number().int().min(1), end_line: z.number().int().min(1), score: z.number().finite(), snippet: z.string(), tags: z.array(z.string()) });
export const searchResponse = z.strictObject({ matches: z.array(match), mode: z.enum(['hybrid', 'keyword']), truncated: z.boolean(), recall_recorded: z.boolean(), generation: z.string(), degradation: z.string().optional() });
export const getResponse = z.strictObject({ agent_id: agentId, path: z.string(), id: z.string().uuid(), revision, text: z.string(), from: z.number().int().min(1), next_from: z.number().int().min(1).nullable(), line_truncated: z.boolean(), tags: z.array(z.string()) });
export const writeResponse = z.strictObject({ agent_id: agentId, path: z.string(), id: z.string().uuid(), revision, indexing: z.enum(['ready', 'pending']) });
export const deleteResponse = z.strictObject({ deleted: z.string(), dependent_references: z.array(z.strictObject({ path: z.string(), entry_key: z.string() })) });
export const identityResponse = z.strictObject({ agent_id: agentId, api_version: z.literal(API_VERSION) });
export const agentsResponse = z.strictObject({ agents: z.array(agentId) });
export const contextResponse = z.strictObject({ agent_id: agentId, text: z.string(), truncated: z.boolean(), revision: z.string(), generated_at: z.string().datetime() });
export const statusResponse = z.strictObject({ agent_id: agentId, ready: z.boolean(), index: z.unknown(), dreaming: z.unknown(), ingestion: z.unknown(), snapshots: z.unknown() });
export const errorResponse = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string(), retryable: z.boolean() }) });
export type SearchRequest = z.input<typeof searchRequest>;
export type GetRequest = z.input<typeof getRequest>;
export type WriteRequest = z.input<typeof writeRequest>;
export type DeleteRequest = z.input<typeof deleteRequest>;
export type SearchResponse = z.output<typeof searchResponse>;
export type GetResponse = z.output<typeof getResponse>;
export type WriteResponse = z.output<typeof writeResponse>;
export const sessionId = codePointString(256);
const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sessionKind = z.enum(['interactive','cron','heartbeat','subagent','unknown']);
const originClass = z.enum(['owner','agent','system','untrusted']);
export const sessionTextEvent = z.strictObject({
 seq:sequence,time:z.string().datetime(),role:z.enum(['user','assistant']),text:z.string().refine(value=>value.isWellFormed()&&Buffer.byteLength(value)<=65536,'Event segment exceeds 64 KiB or is invalid Unicode'),
 source_digest:revision,source_message_id:z.string().max(256).nullable(),author_id:z.string().max(256).nullable(),origin_class:originClass,session_kind:sessionKind,
 part_index:z.number().int().min(0).max(255),part_count:z.number().int().min(1).max(256),
}).refine(value=>value.part_index<value.part_count,'Invalid segment index');
export const sessionSkipEvent = z.strictObject({seq:sequence,source_digest:revision,skipped_reason:z.enum(['non_message','non_text','generated','oversized'])});
export const sessionEventsRequest = z.strictObject({session_id:sessionId,through_seq:sequence,events:z.array(z.union([sessionTextEvent,sessionSkipEvent])).min(1).max(100)}).refine(value=>value.events.every(event=>event.seq<=value.through_seq),'Event exceeds submitted sequence').refine(value=>Buffer.byteLength(JSON.stringify(value))<=262144,'Event batch exceeds 256 KiB');
export const sessionCursorResponse = z.strictObject({session_id:sessionId,acknowledged_seq:z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER)});
export type SessionEventsRequest=z.input<typeof sessionEventsRequest>;
export const flushCheckpointRequest = z.strictObject({session_id:sessionId,through_seq:sequence});
export const flushCheckpointResponse = z.strictObject({session_id:sessionId,flushed_seq:z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),daily_path:z.string().regex(/^memory\/\d{4}-\d{2}-\d{2}\.md$/)});
