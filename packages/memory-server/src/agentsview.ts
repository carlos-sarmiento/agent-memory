import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CanonicalSession } from '@oripoto/memory-core';

const sessionSchema = z.looseObject({
  id: z.string().min(1),
  source_session_id: z.string().min(1).optional(),
  started_at: z.string().datetime().nullable().optional(),
  ended_at: z.string().datetime().nullable().optional(),
  transcript_revision: z.string().optional(),
});
const sessionPageSchema = z.looseObject({
  sessions: z.array(sessionSchema),
  next_cursor: z.string().min(1).optional(),
});
const messageSchema = z.looseObject({
  id: z.union([z.string(), z.number()]),
  ordinal: z.number().int().min(0).max(1_000_000),
  role: z.enum(['user', 'assistant', 'system', 'tool']).or(z.string()),
  content: z.string(),
  timestamp: z.string().default(''),
  is_system: z.boolean().default(false),
  source_type: z.string().default(''),
  source_subtype: z.string().default(''),
});
const messagePageSchema = z.looseObject({
  messages: z.array(messageSchema),
  count: z.number().int().nonnegative(),
  last_ordinal: z.number().int().nonnegative().optional(),
});

export interface AgentsViewOptions {
  baseUrl: string;
  machines: Readonly<Record<string, string>>;
  lookbackDays: number;
  /** Bearer token for a history server that requires API authentication. */
  token?: string;
  fetch?: typeof fetch;
}

/**
 * The words a person wrote in a chat message. The bridge delivers each human message
 * wrapped for the agent: an author line, then optional fork-context, reply-preview and
 * structured-context blocks, then the text itself. The context JSON repeats channel
 * metadata and recent messages, so dreaming would otherwise mistake it for the person's
 * own statements. The context block ends at the first closing tag that leaves valid JSON,
 * since quoted messages inside it may contain the tag.
 */
export function chatAuthoredText(content: string): string {
  let rest = content;
  const identity = /^\[Chat author: [^\n]*\]\n?/.exec(rest);
  if (identity) rest = rest.slice(identity[0].length);
  for (const tag of ['chat_fork_context', 'untrusted_reply_preview']) {
    if (!rest.startsWith(`<${tag}>`)) continue;
    const end = rest.indexOf(`</${tag}>`);
    if (end < 0) return '';
    rest = rest.slice(end + tag.length + 3).replace(/^\n/, '');
  }
  const open = '<chat_message_context>', close = '</chat_message_context>';
  if (rest.startsWith(open)) {
    let end = rest.indexOf(close);
    for (; end >= 0; end = rest.indexOf(close, end + 1)) { try { JSON.parse(rest.slice(open.length, end)); break; } catch { /* the tag was inside a quoted message */ } }
    if (end < 0) return '';
    rest = rest.slice(end + close.length).replace(/^\n/, '');
  }
  return rest.trim();
}

function digest(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function dayBefore(now: Date, days: number) { return new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10); }

/** Read-only conversation source over the AgentsView session API. The history server remains the sole durable transcript owner. */
export class AgentsViewSource {
  private readonly base: URL;
  private readonly request: typeof fetch;
  constructor(private readonly options: AgentsViewOptions) {
    this.base = new URL(options.baseUrl.endsWith('/') ? options.baseUrl : options.baseUrl + '/');
    this.request = options.fetch ?? globalThis.fetch;
  }
  private async json<T>(url: URL, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;
    const response = await this.request(url, { headers, redirect: 'error', signal });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`AgentsView returned HTTP ${String(response.status)}`); }
    return schema.parse(await response.json());
  }
  private async sessions(agent: string, now: Date, signal: AbortSignal) {
    const machine = this.options.machines[agent];
    if (!machine) throw new Error(`AgentsView machine is not configured for ${agent}`);
    const result: z.infer<typeof sessionSchema>[] = []; let cursor: string | undefined;
    do {
      const url = new URL('api/v1/sessions', this.base);
      for (const [key, value] of Object.entries({ agent: 'deepseek-harness', machine, date_from: dayBefore(now, this.options.lookbackDays), limit: '500', include_one_shot: 'true', include_automated: 'true', include_children: 'true' })) url.searchParams.set(key, value);
      if (cursor) url.searchParams.set('cursor', cursor);
      const page = await this.json(url, sessionPageSchema, signal); result.push(...page.sessions); cursor = page.next_cursor;
    } while (cursor);
    return result;
  }
  private async messages(id: string, signal: AbortSignal) {
    const result: z.infer<typeof messageSchema>[] = []; let from = 0;
    for (;;) {
      const url = new URL(`api/v1/sessions/${encodeURIComponent(id)}/messages`, this.base);
      url.searchParams.set('from', String(from)); url.searchParams.set('limit', '500'); url.searchParams.set('direction', 'asc');
      const page = await this.json(url, messagePageSchema, signal); result.push(...page.messages);
      if (!page.messages.length || page.messages.length < 500 || page.last_ordinal === undefined) break;
      if (page.last_ordinal < from) throw new Error('AgentsView pagination did not advance');
      from = page.last_ordinal + 1;
    }
    return result;
  }
  async load(agent: string, now: Date, signal: AbortSignal): Promise<CanonicalSession[]> {
    const sessions: CanonicalSession[] = [];
    for (const metadata of await this.sessions(agent, now, signal)) {
      signal.throwIfAborted(); const messages = await this.messages(metadata.id, signal);
      if (!messages.length) continue;
      const interactive = messages.some(message => message.role === 'user' && message.source_type === 'chat-authenticated-input');
      if (!interactive) continue;
      const byOrdinal = new Map(messages.map(message => [message.ordinal, message]));
      const acknowledgedSeq = Math.max(...byOrdinal.keys()); const events: CanonicalSession['events'] = [];
      for (let seq = 0; seq <= acknowledgedSeq; seq++) {
        const message = byOrdinal.get(seq); const source_digest = digest(message ?? { missing: seq });
        const admitted = message && ((message.role === 'user' && message.source_type === 'chat-authenticated-input') || (message.role === 'assistant' && !message.is_system));
        if (!admitted || !message.content.isWellFormed() || Buffer.byteLength(message.content) > 16777216) { events.push({ seq, source_digest, skipped_reason: message && Buffer.byteLength(message.content) > 16777216 ? 'oversized' : 'generated' }); continue; }
        const text = message.role === 'user' ? chatAuthoredText(message.content) : message.content;
        if (!/[\p{L}\p{N}]/u.test(text)) { events.push({ seq, source_digest, skipped_reason: 'non_text' }); continue; }
        const time = z.string().datetime().safeParse(message.timestamp).success ? message.timestamp : metadata.ended_at ?? metadata.started_at ?? now.toISOString();
        events.push({ seq, time, role: message.role as 'user'|'assistant', text, source_digest, source_message_id: String(message.id), author_id: null, origin_class: message.role === 'assistant' ? 'agent' : message.source_subtype === 'chat-human' ? 'owner' : 'untrusted', session_kind: 'interactive' });
      }
      sessions.push({ sessionId: metadata.source_session_id ?? metadata.id.replace(/^deepseek-harness:/, ''), acknowledgedSeq, events });
    }
    return sessions;
  }
}
