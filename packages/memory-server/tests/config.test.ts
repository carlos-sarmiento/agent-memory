import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { stringify } from 'yaml';
import { expect, it } from 'vitest';
import { durationMs, loadConfig, parseDurationMs, serviceConfigSchema } from '../src/config.js';
import { loadNebartvaConfig } from '../src/nebartva.js';

it('loads explicit offline configuration and rejects shared credentials or physical path overlap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-config-'));
  const configPath = join(root, 'service.yaml');
  const tokenA = randomBytes(32).toString('base64url');
  const config = { repository_root: join(root, 'repo'), cache_root: join(root, 'cache'), agents: { a: { token_file: join(root, 'a-token') } }, admin: { token_file: join(root, 'admin-token') }, dreaming: { enabled: false }, git: { url: 'ssh://git@example.test/owner/memory.git', private_key: 'private-key-fixture' } };
  try {
    await writeFile(config.agents.a.token_file, tokenA + '\n');
    await writeFile(config.admin.token_file, randomBytes(32).toString('hex'));
    await writeFile(configPath, stringify(config));
    const loaded = await loadConfig(configPath);
    expect(loaded.config).toMatchObject({ bind: { host: '0.0.0.0', port: 8080 }, mcp: { enabled: false, allowed_origins: [] }, embeddings: { enabled: false }, reconciliation: { interval: '1h' }, dreaming: { frequency: '0 3 * * *', timezone: 'America/Chicago' }, git: { push: true, url: config.git.url } });
    expect(loaded.gitPrivateKey).toBe(config.git.private_key);
    expect(loaded.config.git).not.toHaveProperty('private_key');
    expect(loaded.agents.a?.token).toBe(tokenA);
    await writeFile(config.admin.token_file, tokenA);
    await expect(loadConfig(configPath)).rejects.toThrow('unique');
    await writeFile(config.admin.token_file, randomBytes(32).toString('hex'));
    await mkdir(config.repository_root);
    await symlink(config.repository_root, config.cache_root);
    await expect(loadConfig(configPath)).rejects.toThrow('disjoint');
    await rm(config.cache_root);
    await writeFile(join(config.repository_root, 'secret'), tokenA);
    config.agents.a.token_file = join(config.repository_root, 'secret');
    await writeFile(configPath, stringify(config));
    await expect(loadConfig(configPath)).rejects.toThrow('Credentials cannot');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('requires complete enabled provider settings, strict outer keys, timezones and cron', () => {
  const base = { repository_root: '/tmp/repo', cache_root: '/tmp/cache', agents: { a: { token_file: '/tmp/a' } }, admin: { token_file: '/tmp/admin' }, dreaming: { enabled: false } };
  for (const delta of [
    { mcp: { allowed_origins: ['https://example.test/path'] } },
    { mcp: { allowed_origins: ['file://example.test'] } },
    { mcp: { allowed_origins: ['*'] } },
    { dreaming: {} }, { embeddings: { enabled: true } }, { unknown: true },
    { dreaming: { enabled: false, timezone: 'Invalid/Timezone' } },
    { dreaming: { enabled: false, frequency: '* * * * * *' } },
    { reconciliation: { interval: '0s' } },
    { admin: { host: '0.0.0.0', token_file: '/tmp/admin' } },
    { inference: { base_url: 'https://user:secret@example.test', token_file: '/tmp/token' } },
  ]) expect(serviceConfigSchema.safeParse({ ...base, ...delta }).success).toBe(false);
});

it('requires a complete forward-auth gateway identity configuration for dashboard operators', () => {
  const base = { repository_root: '/tmp/repo', cache_root: '/tmp/cache', agents: { a: { token_file: '/tmp/a' } }, admin: { token_file: '/tmp/admin' }, dreaming: { enabled: false } };
  const browser = { host: 'memory.example.com', trusted_proxy_ips: ['192.0.2.10'], allowed_groups: ['admins'] };
  const nebartva = { authority_url: 'https://nebartva.example.test', service_id: 'agent-memory', service_token_file: '/tmp/service', validation_token_file: '/tmp/validate' };
  const { agents: _bearerAgents, ...nebartvaBase } = base;
  for (const config of [{ ...nebartvaBase, nebartva, browser }, { ...base, browser }]) expect(serviceConfigSchema.safeParse(config).success).toBe(true);
  const parsed = serviceConfigSchema.parse({ ...base, browser: { ...browser, host: 'Memory.Example.COM:8443', allowed_groups: undefined } });
  // The host is lowercased to form the write Origin; a missing allowed list admits nobody; header names default to Remote-*.
  expect(parsed.browser).toEqual({ host: 'memory.example.com:8443', trusted_proxy_ips: ['192.0.2.10'], allowed_groups: [],
    headers: { user: 'Remote-User', email: 'Remote-Email', name: 'Remote-Name', groups: 'Remote-Groups', group_separator: ',' } });
  expect(serviceConfigSchema.parse({ ...base, browser: { ...browser, allowed_groups: ['admins', 'superusers', 'team.ops:read-1'] } }).browser!.allowed_groups).toEqual(['admins', 'superusers', 'team.ops:read-1']);
  const custom = serviceConfigSchema.parse({ ...base, browser: { ...browser, headers: { user: 'X-Forwarded-User', email: 'none', name: 'none', group_separator: '|' } } });
  expect(custom.browser!.headers).toEqual({ user: 'X-Forwarded-User', email: 'none', name: 'none', groups: 'Remote-Groups', group_separator: '|' });
  const { host: _host, ...withoutHost } = browser; const { trusted_proxy_ips: _ips, ...withoutProxies } = browser;
  for (const bad of [
    // Removed keys are rejected by the strict schema.
    { ...browser, issuer: 'https://id.example.com' },
    { ...browser, owner_email: 'operator@example.com' },
    withoutHost, withoutProxies,
    { ...browser, host: 'https://memory.example.com' }, { ...browser, host: 'memory.example.com/ui' }, { ...browser, host: 'memory.example.com:0' }, { ...browser, host: 'memory.example.com:70000' }, { ...browser, host: '' }, { ...browser, host: 'bad_host' },
    { ...browser, trusted_proxy_ips: [] }, { ...browser, trusted_proxy_ips: ['reverse-proxy'] }, { ...browser, trusted_proxy_ips: ['192.0.2.0/24'] }, { ...browser, trusted_proxy_ips: ['192.0.2.10', '192.0.2.10'] },
    { ...browser, allowed_groups: [''] }, { ...browser, allowed_groups: ['bad group'] }, { ...browser, allowed_groups: ['a'.repeat(65)] }, { ...browser, allowed_groups: ['admins,users'] }, { ...browser, allowed_groups: ['grüppe'] }, { ...browser, allowed_groups: ['admins', 'admins'] }, { ...browser, allowed_groups: 'admins' },
    { ...browser, headers: { user: 'none' } }, { ...browser, headers: { groups: 'None' } }, { ...browser, headers: { user: 'Remote User' } }, { ...browser, headers: { email: 'Remote:Email' } },
    { ...browser, headers: { group_separator: '/' } }, { ...browser, headers: { extra: 'X' } },
  ]) expect(serviceConfigSchema.safeParse({ ...nebartvaBase, nebartva, browser: bad }).success, JSON.stringify(bad)).toBe(false);
  // The old ui block is gone.
  expect(serviceConfigSchema.safeParse({ ...base, ui: browser }).success).toBe(false);
});

it('configures the protected owner namespace with a neutral default', () => {
  const base = { repository_root: '/tmp/repo', cache_root: '/tmp/cache', agents: { a: { token_file: '/tmp/a' } }, admin: { token_file: '/tmp/admin' }, dreaming: { enabled: false } };
  expect(serviceConfigSchema.parse(base).owner_namespace).toBe('owner');
  expect(serviceConfigSchema.parse({ ...base, owner_namespace: 'personal' }).owner_namespace).toBe('personal');
  for (const bad of ['', 'Has Caps', '-leading', 'a'.repeat(65)]) expect(serviceConfigSchema.safeParse({ ...base, owner_namespace: bad }).success, bad).toBe(false);
});

it('allows protected fact-only owner dreaming without a fabricated conversation machine', () => {
  const base = { repository_root: '/tmp/repo', cache_root: '/tmp/cache', admin: { token_file: '/tmp/admin' }, nebartva: { authority_url: 'https://authority.example.test', service_id: 'agent-memory', service_token_file: '/tmp/service', validation_token_file: '/tmp/validate' }, inference: { base_url: 'https://inference.example.test', token_file: '/tmp/inference' }, dreaming: { enabled: true }, agents: { owner: { timezone: 'America/Chicago' } } };
  expect(serviceConfigSchema.safeParse(base).success).toBe(true);
  expect(serviceConfigSchema.safeParse({ ...base, agents: {} }).success).toBe(true);
  expect(serviceConfigSchema.safeParse({ ...base, inference: undefined }).success).toBe(false);
  expect(serviceConfigSchema.safeParse({ ...base, agents: { ...base.agents, nova: {} } }).success).toBe(false);
  expect(serviceConfigSchema.safeParse({ ...base, agentsview: { base_url: 'https://history.example.test' }, agents: { ...base.agents, nova: { agentsview_machine: 'nova' } } }).success).toBe(true);
  expect(serviceConfigSchema.safeParse({ ...base, agentsview: { base_url: 'https://history.example.test', token_file: '/run/secrets/history' }, agents: { ...base.agents, nova: { agentsview_machine: 'nova' } } }).success).toBe(true);
  expect(serviceConfigSchema.safeParse({ ...base, agentsview: { base_url: 'https://history.example.test', token_file: 'relative/history' }, agents: { ...base.agents, nova: { agentsview_machine: 'nova' } } }).success).toBe(false);
});

it('rejects legacy owner config grants so only Nebartva controls access', () => {
  const base = { repository_root: '/tmp/repo', cache_root: '/tmp/cache', agents: { a: { token_file: '/tmp/a' } }, admin: { token_file: '/tmp/admin' }, dreaming: { enabled: false } };
  expect(serviceConfigSchema.safeParse(base).success).toBe(true);
  for (const buckets of [{}, { owner: { readers: ['a'] } }, { owner: { grants: { a: { read: true } } } }, null, 'owner']) {
    expect(serviceConfigSchema.safeParse({ ...base, buckets }).success).toBe(false);
  }
});

it('parses durations with the duration grammar only', () => {
  for (const [value, ms] of [['0s', 0], ['0ms', 0], ['500ms', 500], ['30s', 30000], ['5m', 300000], ['48h', 172800000], ['14d', 1209600000]] as const) expect(parseDurationMs(value)).toBe(ms);
  for (const value of ['', '5', 's', '05s', '-1s', '+1s', '1.5s', '1h30m', ' 5s', '5s ', '5 s', '5S', '5sec', '1us', '1w', '5s\n', '9'.repeat(30) + 'd']) expect(() => parseDurationMs(value), value).toThrow();
  expect(() => durationMs('0s')).toThrow();
  expect(() => durationMs('25d')).toThrow();
  expect(durationMs('1h')).toBe(3600000);
});

it('reads the Nebartva timeout and AgentsView lookback as duration strings', () => {
  const nebartva = { authority_url: 'https://authority.example.test', service_id: 'agent-memory', service_token_file: '/tmp/service', validation_token_file: '/tmp/validate' };
  const base = { repository_root: '/tmp/repo', cache_root: '/tmp/cache', admin: { token_file: '/tmp/admin' }, dreaming: { enabled: false }, nebartva, agentsview: { base_url: 'https://history.example.test' } };
  const parse = (delta: object) => serviceConfigSchema.safeParse({ ...base, ...delta });
  const defaults = parse({});
  const timeoutOf = (value: unknown) => loadNebartvaConfig(value, { readTokenFile: () => 't'.repeat(32) }).timeoutMs;
  expect(defaults.success && [timeoutOf(defaults.data.nebartva), defaults.data.agentsview?.lookback]).toEqual([5000, 30 * 86400000]);
  const explicit = parse({ nebartva: { ...nebartva, timeout: '1500ms' }, agentsview: { base_url: 'https://history.example.test', lookback: '2d' } });
  expect(explicit.success && [timeoutOf(explicit.data.nebartva), explicit.data.agentsview?.lookback]).toEqual([1500, 2 * 86400000]);
  for (const timeout of [5000, '5000', '31s', '0s', '1m5s', '5 s']) expect(parse({ nebartva: { ...nebartva, timeout } }).success, String(timeout)).toBe(false);
  for (const lookback of [2, '2', '0d', '36h', '366d', '1d12h']) expect(parse({ agentsview: { base_url: 'https://history.example.test', lookback } }).success, String(lookback)).toBe(false);
  expect(parse({ nebartva: { ...nebartva, timeout_ms: 5000 } }).success).toBe(false);
  expect(parse({ nebartva: { ...nebartva, timeout_seconds: 5 } }).success).toBe(false);
  expect(parse({ nebartva: { ...nebartva, service_id: undefined } }).success).toBe(false);
  expect(parse({ nebartva: { ...nebartva, service_token_file: 'relative/service' } }).success).toBe(false);
  expect(parse({ agentsview: { base_url: 'https://history.example.test', lookback_days: 2 } }).success).toBe(false);
});
