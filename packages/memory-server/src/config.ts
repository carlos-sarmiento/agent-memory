import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { agentId } from '@oripoto/memory-client';
import { CronExpressionParser } from 'cron-parser';
import { DEFAULT_HEADERS, GROUP_NAME, GROUP_SEPARATORS, HEADER_NAME } from './browser-identity.js';
import { DEFAULT_OWNER_NAMESPACE } from './owner.js';
import { isResourceError, type ResourceConfig } from '@oripoto/nebartva-resource';
import { loadNebartvaConfig } from './nebartva.js';

/** Stand-in token for validating the block's shape without reading token files. */
const SHAPE_ONLY_TOKEN = 'shape-only-token-'.padEnd(32, 'x');
const nebartvaIssue = (error: unknown) => isResourceError(error) ? error.message : 'Invalid Nebartva configuration';

const absolutePath = z.string().min(1).refine(isAbsolute, 'Path must be absolute');
const timezone = z.string().refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; } }, 'Invalid timezone');
const baseUrl = z.url().refine(value => { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash; }, 'Invalid provider base URL');
const origin = z.string().refine(value => {
  const url = URL.parse(value);
  return url !== null && ['http:', 'https:'].includes(url.protocol) && url.origin === value;
}, 'Use an exact HTTP(S) origin');
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A lowercase DNS host name with an optional port, as sent in the Host header. */
function validHost(value: string) {
  const [name, port, ...rest] = value.split(':');
  return !rest.length && name!.length <= 253 && name!.split('.').every(label => HOST_LABEL.test(label))
    && (port === undefined || (/^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535));
}
const port = z.number().int().min(1).max(65535);
// Identity header names. The user and groups headers are required, so they cannot be "none".
const requiredHeader = z.string().regex(HEADER_NAME, 'Use an HTTP header name').refine(name => name.toLowerCase() !== 'none', 'Required header cannot be none');
const optionalHeader = z.union([z.literal('none'), z.string().regex(HEADER_NAME, 'Use an HTTP header name or none')]);
const DURATION = /^(0|[1-9][0-9]*)(ms|s|m|h|d)$/;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
/** Parse an duration (one non-negative integer and one unit of ms, s, m, h or d; a day is exactly 24 hours) into milliseconds. Fractions, compounds such as 1h30m, signs, whitespace and uppercase are rejected. */
export function parseDurationMs(value: string): number {
  const match = DURATION.exec(value);
  if (!match) throw new Error('Invalid duration');
  const result = Number(match[1]) * UNIT_MS[match[2]!]!;
  if (!Number.isSafeInteger(result)) throw new Error('Duration too large');
  return result;
}
/** A positive duration usable as a Node timer delay. */
export function durationMs(value: string): number {
  const result = parseDurationMs(value);
  if (result === 0) throw new Error('Duration must be positive');
  if (result > 2147483647) throw new Error('Duration exceeds timer capacity');
  return result;
}
const duration = z.string().regex(DURATION);
/** A duration string bounded to [min, max] milliseconds and, when given, a whole multiple of step milliseconds. Parses to milliseconds. */
function boundedDuration(min: number, max: number, message: string, step = 1) {
  return z.string().transform((value, ctx) => {
    let ms: number;
    try { ms = parseDurationMs(value); } catch { ms = NaN; }
    if (!(ms >= min && ms <= max && ms % step === 0)) { ctx.addIssue({ code: 'custom', message }); return z.NEVER; }
    return ms;
  });
}
export const serviceConfigSchema = z.strictObject({
  bind: z.strictObject({ host: z.string().default('0.0.0.0'), port: port.default(8080) }).prefault({}),
  mcp: z.strictObject({
    enabled: z.boolean().default(false),
    allowed_origins: z.array(origin).default([]),
  }).prefault({}),
  // The Nebartva config block, validated by @oripoto/nebartva-resource (token files are read later, in loadConfig).
  nebartva: z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
    try { loadNebartvaConfig(value, { readTokenFile: () => SHAPE_ONLY_TOKEN }); }
    catch (error) { ctx.addIssue({ code: 'custom', message: nebartvaIssue(error) }); }
  }).optional(),
  // Protected namespace for the operator's personal memory, reachable only with the memory.owner grant.
  owner_namespace: agentId.default(DEFAULT_OWNER_NAMESPACE),
  repository_root: absolutePath,
  cache_root: absolutePath,
  agents: z.record(agentId, z.strictObject({ token_file: absolutePath.optional(), timezone: timezone.optional(), dream_model: z.string().trim().min(1).optional(), agentsview_machine: z.string().trim().min(1).optional() })).default({}),

  admin: z.strictObject({ host: z.literal('127.0.0.1').default('127.0.0.1'), port: port.default(8081), token_file: absolutePath }),
  // Dashboard operators: identity headers set by a forward-auth gateway (Authelia, Authentik, oauth2-proxy, ...), accepted
  // only from the exact proxy socket peer. The proxy must strip client-sent copies of every configured header. The request
  // Host header is never checked: the reverse proxy already routed on it, so the socket peer is the trust boundary. `host`
  // is the public dashboard host name that forms the https://<host> Origin CSRF-bound writes must carry.
  // trusted_proxy_ips are exact socket peers (no CIDRs, no names). allowed_groups lists exact, case-sensitive group names;
  // an empty or missing list admits nobody. `headers` names the identity headers; email and name accept "none".
  browser: z.strictObject({
    host: z.string().transform(value => value.toLowerCase()).refine(validHost, 'Use the dashboard host name with an optional port'),
    trusted_proxy_ips: z.array(z.union([z.ipv4(), z.ipv6()])).min(1).refine(ips => new Set(ips).size === ips.length, 'Duplicate trusted proxy IP'),
    allowed_groups: z.array(z.string().regex(GROUP_NAME, 'Use a group name matching ^[A-Za-z0-9._:-]{1,64}$')).refine(groups => new Set(groups).size === groups.length, 'Duplicate allowed group').default([]),
    headers: z.strictObject({
      user: requiredHeader.default(DEFAULT_HEADERS.user),
      email: optionalHeader.default(DEFAULT_HEADERS.email),
      name: optionalHeader.default(DEFAULT_HEADERS.name),
      groups: requiredHeader.default(DEFAULT_HEADERS.groups),
      group_separator: z.enum(GROUP_SEPARATORS).default(DEFAULT_HEADERS.group_separator),
    }).prefault({}),
  }).optional(),
  inference: z.strictObject({ base_url: baseUrl, token_file: absolutePath, model: z.string().trim().min(1).default('MainModel'), context_window: z.number().int().min(4097).default(32768) }).optional(),
  embeddings: z.strictObject({ enabled: z.boolean().default(false), base_url: baseUrl.optional(), token_file: absolutePath.optional(), model: z.string().trim().min(1).optional() }).prefault({}),
  reconciliation: z.strictObject({ interval: duration.default('1h') }).prefault({}),
  dreaming: z.strictObject({ enabled: z.boolean().default(true), frequency: z.string().default('0 3 * * *'), timezone: timezone.default('America/Chicago'), upstream: z.record(z.string(), z.unknown()).default({}) }).prefault({}),
  agentsview: z.strictObject({ base_url: baseUrl, lookback: boundedDuration(86400000, 365 * 86400000, 'Use whole days from 1d to 365d, such as 30d', 86400000).default(30 * 86400000), token_file: absolutePath.optional() }).optional(),
  git: z.strictObject({
    enabled: z.boolean().default(true), remote: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).default('origin'),
    branch: z.string().min(1).default('main'), push: z.boolean().default(true), url: z.string().trim().min(1).optional(),
    private_key: z.string().min(1).max(16384).optional(),
  }).prefault({}),
}).superRefine((value, ctx) => {
  if (!value.nebartva && !Object.keys(value.agents).length) ctx.addIssue({ code: 'custom', path: ['agents'], message: 'At least one bearer credential required' });
  for (const [id, agent] of Object.entries(value.agents)) {
    if (value.nebartva ? agent.token_file !== undefined : agent.token_file === undefined) ctx.addIssue({ code: 'custom', path: ['agents', id, 'token_file'], message: 'Agent token files are required only in bearer mode and forbidden in Nebartva mode' });
  }
  if (value.dreaming.enabled && !value.inference) ctx.addIssue({ code: 'custom', path: ['inference'], message: 'Dreaming requires explicit inference configuration' });
  const conversationAgents = Object.entries(value.agents).filter(([id]) => !(value.nebartva && id === value.owner_namespace));
  if (value.dreaming.enabled && conversationAgents.length > 0 && !value.agentsview) ctx.addIssue({ code: 'custom', path: ['agentsview'], message: 'Dreaming requires AgentsView conversation history' });
  if (value.dreaming.enabled) for (const [id, agent] of conversationAgents) if (!agent.agentsview_machine) ctx.addIssue({ code: 'custom', path: ['agents', id, 'agentsview_machine'], message: 'Dreaming agents require an AgentsView machine identity' });
  if (value.embeddings.enabled && (!value.embeddings.base_url || !value.embeddings.token_file || !value.embeddings.model)) ctx.addIssue({ code: 'custom', path: ['embeddings'], message: 'Enabled embeddings require URL, token file and model' });
  try { durationMs(value.reconciliation.interval); } catch { ctx.addIssue({ code: 'custom', path: ['reconciliation', 'interval'], message: 'Invalid reconciliation interval' }); }
  try {
    if (value.dreaming.frequency.trim().split(/\s+/).length !== 5) throw new Error();
    CronExpressionParser.parse(value.dreaming.frequency, { tz: value.dreaming.timezone });
  } catch { ctx.addIssue({ code: 'custom', path: ['dreaming', 'frequency'], message: 'Invalid five-field cron schedule' }); }
});
export type ServiceConfig = z.output<typeof serviceConfigSchema>;

/** Resolve existing ancestors as well as the not-yet-created suffix. */
async function physicalPath(path: string): Promise<string> {
  try { return await realpath(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(await physicalPath(dirname(path)), relative(dirname(path), path));
  }
}
function inside(parent: string, child: string) { const rel = relative(parent, child); return !rel || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)); }
async function token(path: string, namespaceCredential: boolean): Promise<string> {
  const raw = await readFile(path, 'utf8');
  const value = raw.replace(/\r?\n$/, '');
  if (!value || /\s/.test(value) || value.length > 16384) throw new Error('Invalid credential file');
  if (namespaceCredential) {
    const bytes = /^[a-fA-F0-9]{64,}$/.test(value) && value.length % 2 === 0 ? Buffer.from(value, 'hex') : /^[A-Za-z0-9+/_-]+={0,2}$/.test(value) ? Buffer.from(value, 'base64') : Buffer.alloc(0);
    if (bytes.length < 32) throw new Error('Namespace credentials must encode at least 32 random bytes');
  }
  return value;
}
export async function loadConfig(path: string) {
  const document = parseDocument(await readFile(path, 'utf8'), { uniqueKeys: true });
  if (document.errors.length) throw new Error('Invalid service YAML');
  // Do not include Zod values or credential contents in startup errors.
  const parsed = serviceConfigSchema.safeParse(document.toJS({ maxAliasCount: 100 }));
  if (!parsed.success) throw new Error('Invalid service configuration: ' + parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
  const config = parsed.data;
  const gitPrivateKey = config.git.private_key; delete config.git.private_key;
  config.repository_root = await physicalPath(resolve(config.repository_root));
  config.cache_root = await physicalPath(resolve(config.cache_root));
  if (inside(config.repository_root, config.cache_root) || inside(config.cache_root, config.repository_root)) throw new Error('Repository and cache roots must be disjoint');
  const credentialPaths = [config.admin.token_file, ...Object.values(config.agents).map(agent => agent.token_file), config.inference?.token_file, config.embeddings.token_file, config.nebartva?.service_token_file, config.nebartva?.validation_token_file, config.agentsview?.token_file].filter((value): value is string => typeof value === 'string');
  for (const credentialPath of credentialPaths) if (inside(config.repository_root, await physicalPath(credentialPath))) throw new Error('Credentials cannot be stored inside the memory repository');
  const agents: Record<string, { token?: string; timezone: string; dream_model?: string; agentsview_machine?: string }> = {};
  const hashes = new Set<string>();
  const unique = (value: string) => { const hash = createHash('sha256').update(value).digest('hex'); if (hashes.has(hash)) throw new Error('Agent and admin credentials must be unique'); hashes.add(hash); return value; };
  const adminToken = unique(await token(config.admin.token_file, true));
  for (const [id, agent] of Object.entries(config.agents)) agents[id] = { token: agent.token_file ? unique(await token(agent.token_file, true)) : undefined, timezone: agent.timezone ?? config.dreaming.timezone, dream_model: agent.dream_model, agentsview_machine: agent.agentsview_machine };
  let nebartva: ResourceConfig | undefined;
  if (config.nebartva) {
    try { nebartva = loadNebartvaConfig(config.nebartva); }
    catch (error) { throw new Error('Invalid service configuration: nebartva: ' + nebartvaIssue(error)); }
    unique(nebartva.serviceToken.reveal()); unique(nebartva.validationToken.reveal());
  }
  return { config, agents, adminToken, gitPrivateKey, nebartva, inferenceToken: config.inference ? await token(config.inference.token_file, false) : undefined, embeddingToken: config.embeddings.enabled ? await token(config.embeddings.token_file!, false) : undefined, historyToken: config.agentsview?.token_file ? await token(config.agentsview.token_file, false) : undefined };
}
