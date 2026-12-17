import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

/**
 * Operator identity from a forward-auth gateway (Authelia, Authentik,
 * oauth2-proxy, ...).
 *
 * The dashboard has no users of its own. The gateway signs the human in and
 * sets identity headers whose names are configurable (`browser.headers`;
 * defaults Remote-User, Remote-Email, Remote-Name, Remote-Groups). Those
 * headers mean something only when they arrive from the exact trusted proxy
 * socket peer, and the proxy must strip or overwrite client-sent copies of
 * every configured header. The request `Host` header is never compared: the
 * service is reachable only through the reverse proxy, which already routed on
 * it, so the exact proxy peer is the whole trust boundary. A verified human is
 * admitted only when the groups header contains one of the configured allowed
 * groups; an empty allowed list admits nobody.
 *
 * A request that fails the identity checks, or whose groups header breaks the
 * gateway contract, is unauthenticated (401 `authentication_required`). Only a
 * well-formed group list matching no allowed group is not allowed (403
 * `group_not_allowed`). Agents never use this path; they authenticate with
 * Nebartva attestations (or bearer tokens in bearer mode).
 */

/** Group names as forwarded by the gateway and as configured. */
export const GROUP_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
export const MAX_GROUPS = 32;
const MAX_GROUPS_HEADER_BYTES = 4096;
const MAX_NAME_BYTES = 256;
const MAX_EMAIL_BYTES = 254;
/** HTTP header names accepted in `browser.headers`. */
export const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
/** Characters that may separate groups in the groups header. */
export const GROUP_SEPARATORS = [',', '|', ';', ' '] as const;

export interface BrowserHeaders {
  user: string;
  /** Header name, or `none` to ignore the email. */
  email: string;
  /** Header name, or `none` to ignore the display name. */
  name: string;
  groups: string;
  group_separator: (typeof GROUP_SEPARATORS)[number];
}

export const DEFAULT_HEADERS: BrowserHeaders = {
  user: 'Remote-User', email: 'Remote-Email', name: 'Remote-Name', groups: 'Remote-Groups', group_separator: ',',
};

export interface BrowserIdentityConfig {
  /**
   * Public dashboard host name, lowercase, with an optional port. It forms the
   * `https://<host>` browser Origin that CSRF-bound writes must carry. It is
   * never compared against the request `Host` header.
   */
  host: string;
  /** Exact proxy socket peers allowed to supply identity headers. */
  trustedProxyIps: readonly string[];
  /** Exact, case-sensitive group names admitted to the dashboard. */
  allowedGroups: readonly string[];
  /** Identity header names; each unset one takes its default. */
  headers?: Partial<BrowserHeaders>;
}

export interface Operator {
  /** The gateway's user header value. */
  subject: string;
  /** Audit and attribution principal: `human:<subject>`. */
  principal: string;
  /** Decoded display name; display text only, never an authority. */
  name: string | null;
  /** Unverified email; never used to authorize, key, or record anything. */
  email: string | null;
  groups: readonly string[];
}

export type Admission =
  | { kind: 'admitted'; operator: Operator }
  | { kind: 'unauthenticated' }
  | { kind: 'not_allowed' };

/** The configured header names, with defaults for every unset one. */
export function resolveHeaders(headers: Partial<BrowserHeaders> | undefined): BrowserHeaders {
  return { ...DEFAULT_HEADERS, ...headers };
}

/** Parse a socket address, unmapping IPv4-mapped IPv6. */
export function peerAddress(value: string | undefined): { address: string; type: 'ipv4' | 'ipv6' } | null {
  if (!value) return null;
  const address = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value)?.[1] ?? value;
  const family = isIP(address);
  return family === 4 ? { address, type: 'ipv4' } : family === 6 ? { address, type: 'ipv6' } : null;
}

/**
 * Return the groups in the one groups header, or null when the header breaks
 * the gateway contract: missing or repeated, over 4096 bytes, more than 32
 * entries, or an entry outside the grammar. Entries are trimmed and repeats
 * dropped; an empty or blank value is an empty list.
 */
export function parseGroups(values: readonly string[] | undefined, separator: string = DEFAULT_HEADERS.group_separator): string[] | null {
  if (values?.length !== 1) return null;
  const raw = values[0]!;
  if (raw.length > MAX_GROUPS_HEADER_BYTES) return null;
  if (raw.trim() === '') return [];
  const entries = raw.split(separator);
  if (entries.length > MAX_GROUPS) return null;
  const groups: string[] = [];
  for (const entry of entries) {
    const group = entry.trim();
    if (!GROUP_NAME.test(group)) return null;
    if (!groups.includes(group)) groups.push(group);
  }
  return groups;
}

/**
 * The display name: plain UTF-8 ("Ada Lovelace") or percent-encoded, decoded
 * only when it contains `%`, as gateways differ. A value that does not
 * percent-decode is kept as sent. Null when absent, repeated, over 256 bytes,
 * not valid UTF-8, empty, padded with whitespace, or containing control or
 * format characters.
 */
export function decodeDisplayName(values: readonly string[] | undefined): string | null {
  if (values?.length !== 1) return null;
  const raw = values[0]!;
  // Node hands header bytes over as latin1, one character per byte.
  if (raw.length > MAX_NAME_BYTES) return null;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(raw, 'latin1')); } catch { return null; }
  if (text.includes('%')) {
    try { text = decodeURIComponent(text); } catch { /* not percent-encoded: keep as sent */ }
  }
  if (text === '' || text !== text.trim() || /[\p{Cc}\p{Cf}]/u.test(text)) return null;
  return text;
}

function auditEmail(values: readonly string[] | undefined): string | null {
  if (values?.length !== 1) return null;
  const value = values[0]!;
  if (value.length > MAX_EMAIL_BYTES) return null;
  return /^[\x21-\x2b\x2d-\x3f\x41-\x7e]+@[\x21-\x2b\x2d-\x3f\x41-\x7e]+$/.test(value) ? value : null;
}

/** Build a request verifier; the configuration is assumed validated by the config schema. */
export function createOperatorVerifier(config: BrowserIdentityConfig | undefined): (request: IncomingMessage) => Admission {
  if (!config) return () => ({ kind: 'unauthenticated' });
  const proxies = new BlockList();
  for (const value of config.trustedProxyIps) {
    const proxy = peerAddress(value);
    if (!proxy) throw new Error('Invalid trusted proxy IP');
    proxies.addAddress(proxy.address, proxy.type);
  }
  const headers = resolveHeaders(config.headers);
  const header = (name: string) => name.toLowerCase();
  const allowed = [...config.allowedGroups];
  return request => {
    // The socket peer is the whole trust boundary; forwarded IPs and the Host header are never consulted.
    const peer = peerAddress(request.socket.remoteAddress);
    if (!peer || !proxies.check(peer.address, peer.type)) return { kind: 'unauthenticated' };
    // Visible ASCII only: the principal is written into audit records.
    const users = request.headersDistinct[header(headers.user)];
    const subject = users?.length === 1 ? users[0]! : '';
    if (!/^[\x21-\x7e]{1,256}$/.test(subject)) return { kind: 'unauthenticated' };
    const groups = parseGroups(request.headersDistinct[header(headers.groups)], headers.group_separator);
    if (!groups) return { kind: 'unauthenticated' };
    if (!allowed.some(group => groups.includes(group))) return { kind: 'not_allowed' };
    const name = headers.name === 'none' ? null : decodeDisplayName(request.headersDistinct[header(headers.name)]);
    const email = headers.email === 'none' ? null : auditEmail(request.headersDistinct[header(headers.email)]);
    return { kind: 'admitted', operator: { subject, principal: `human:${subject}`, name, email, groups } };
  };
}
