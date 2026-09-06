import { createHash } from 'node:crypto';
import { parseDocument, stringify } from 'yaml';
import { z } from 'zod';
import { MemoryError } from '../errors.js';

export const agentIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const provenanceSchema = z.strictObject({
  originClass: z.enum(['owner', 'agent', 'untrusted', 'system']),
  sessionKind: z.enum(['interactive', 'cron', 'heartbeat', 'subagent', 'unknown']),
  observedAt: z.number().finite().nonnegative(),
  supersedesKey: z.string().min(1).optional(),
});
export type Provenance = z.infer<typeof provenanceSchema>;
export const sha256 = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');

export function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 32) throw new MemoryError('validation', 'tags must be an array of at most 32 strings');
  const values = input.map(value => {
    if (typeof value !== 'string') throw new MemoryError('validation', 'tags must be strings');
    const tag = value.trim().normalize('NFC').toLowerCase();
    if (Array.from(tag).length < 1 || Array.from(tag).length > 64 || /\p{Cc}/u.test(tag)) throw new MemoryError('validation', 'tags must contain 1–64 code points without controls');
    return tag;
  });
  return [...new Set(values)].sort(compareCodePoints);
}
export function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a, c => c.codePointAt(0)!); const right = Array.from(b, c => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) { const difference = left[i]! - right[i]!; if (difference) return difference; }
  return left.length - right.length;
}

export interface MarkdownParts { metadata: unknown; body: string; parserView: string; prefixLines: number }
export function parseMarkdown(text: string): MarkdownParts {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return { metadata: undefined, body: text, parserView: text, prefixLines: 0 };
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new MemoryError('validation', 'Unterminated Markdown frontmatter');
  const document = parseDocument(match[1]!, { uniqueKeys: true });
  if (document.errors.length) throw new MemoryError('validation', `Invalid YAML frontmatter: ${document.errors[0]!.message}`);
  let metadata: unknown;
  try { metadata = document.toJS({ maxAliasCount: 0 }); } catch { throw new MemoryError('validation', 'YAML aliases are not accepted'); }
  const prefixLines = (match[0].match(/\n/g) ?? []).length;
  const body = text.slice(match[0].length);
  return { metadata, body, parserView: '\n'.repeat(prefixLines) + body, prefixLines };
}
export function renderMarkdown(metadata: unknown, body: string): string {
  return `---\n${stringify(metadata, { lineWidth: 0 }).trimEnd()}\n---\n${body}`;
}
const recordHeader = z.strictObject({ schema_version: z.literal(1), agent_id: z.string(), namespace: z.string().min(1), key: z.string() });
export function encodeRecord(agent: string, namespace: string, key: string, value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) throw new MemoryError('validation', 'State records require a JSON value');
  const longest = Math.max(2, ...(json.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  return renderMarkdown({ schema_version: 1, agent_id: agent, namespace, key }, `${fence}json\n${json}\n${fence}\n`);
}
export function decodeRecord(text: string): { agent: string; namespace: string; key: string; value: unknown } {
  const parsed = parseMarkdown(text);
  const header = recordHeader.safeParse(parsed.metadata);
  if (!header.success) throw new MemoryError('storage', 'Invalid canonical record header');
  const match = /^(`{3,})json\n([\s\S]*)\n\1\n$/.exec(parsed.body);
  if (!match) throw new MemoryError('storage', 'Invalid canonical record JSON fence');
  try { return { agent: header.data.agent_id, namespace: header.data.namespace, key: header.data.key, value: JSON.parse(match[2]!) as unknown }; }
  catch { throw new MemoryError('storage', 'Invalid canonical record JSON'); }
}
