import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

/**
 * Operator identity from the forward-auth gateway's verified browser headers.
 *
 * The dashboard has no users of its own. forward-auth gateway authenticates humans with
 * OIDC and forwards `Remote-*` identity headers; the reverse proxy strips client copies.
 * Those headers mean something only from the configured proxy socket peer and
 * for the configured issuer. The request `Host` header is never compared: the
 * service is reachable only through the reverse proxy, which already routed on it, so the
 * exact proxy peer is the whole trust boundary, and an extra Host equality
 * would only add failures for aliases, internal names and ports without adding
 * trust. A verified human is admitted only when
 * `Remote-Groups` contains one of the configured allowed groups; an empty
 * allowed list admits nobody.
 *
 * A request that fails the identity checks, or whose groups header breaks the
 * gateway contract, is unauthenticated (401 `authentication_required`). Only a
 * well-formed group list matching no allowed group is not allowed (403
 * `group_not_allowed`).
 */

/** OIDC group names as forwarded by the forward-auth gateway and as configured. */
export const GROUP_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
export const MAX_GROUPS = 32;
const MAX_GROUPS_HEADER_BYTES = 4096;
const MAX_IDENTITY_VALUE_BYTES = 2048;
const MAX_NAME_BYTES = 256;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

export interface BrowserIdentityConfig {
  /**
   * Public dashboard host name, lowercase, with an optional port. It forms the
   * `https://<host>` browser Origin that CSRF-bound writes must carry. It is
   * never compared against the request `Host` header.
   */
  host: string;
  /** Exact `Remote-Issuer` value. */
  issuer: string;
  /** Exact proxy socket peers allowed to supply identity headers. */
  trustedProxyIps: readonly string[];
  /** Exact, case-sensitive OIDC group names admitted to the dashboard. */
  allowedGroups: readonly string[];
}

export interface Operator {
  subject: string;
  /** Opaque gateway session fingerprint; an identifier, not a credential. */
  session: string;
  /** Audit and attribution principal. */
  principal: string;
  /** Decoded display name; display text only, never an authority. */
  name: string | null;
  groups: readonly string[];
}

export type Admission =
  | { kind: 'admitted'; operator: Operator }
  | { kind: 'unauthenticated' }
  | { kind: 'not_allowed' };

/** Parse a socket address, unmapping IPv4-mapped IPv6. */
export function peerAddress(value: string | undefined): { address: string; type: 'ipv4' | 'ipv6' } | null {
  if (!value) return null;
  const address = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value)?.[1] ?? value;
  const family = isIP(address);
  return family === 4 ? { address, type: 'ipv4' } : family === 6 ? { address, type: 'ipv6' } : null;
}

/**
 * Return the groups in the one `Remote-Groups` header, or null when the header
 * breaks the gateway contract: missing or repeated, an entry empty, ill-formed
 * or repeated, or more than 32 entries. Entries are split on `,` without
 * trimming; an empty value is an empty list.
 */
export function parseGroups(values: readonly string[] | undefined): string[] | null {
  if (values?.length !== 1) return null;
  const raw = values[0]!;
  if (raw.length > MAX_GROUPS_HEADER_BYTES) return null;
  if (raw === '') return [];
  const groups = raw.split(',');
  if (groups.length > MAX_GROUPS || new Set(groups).size !== groups.length) return null;
  return groups.every(group => GROUP_NAME.test(group)) ? groups : null;
}

/**
 * Strictly decode `Remote-Name`, or null when it is absent or unusable. `+` is
 * not a space. A repeated, oversized, badly escaped, non-UTF-8, or
 * control-character name is treated as absent.
 */
export function decodeDisplayName(values: readonly string[] | undefined): string | null {
  if (values?.length !== 1) return null;
  const raw = values[0]!;
  if (raw.length > MAX_NAME_BYTES || !VISIBLE_ASCII.test(raw)) return null;
  const bytes: number[] = [];
  for (let index = 0; index < raw.length; index++) {
    if (raw[index] !== '%') { bytes.push(raw.charCodeAt(index)); continue; }
    const hex = raw.slice(index + 1, index + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
    bytes.push(Number.parseInt(hex, 16)); index += 2;
  }
  let name: string;
  try { name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes)); } catch { return null; }
  if (!name || name.trim() !== name || /\p{Cc}/u.test(name)) return null;
  return name;
}

function single(request: IncomingMessage, name: string): string | null {
  const values = request.headersDistinct[name];
  if (values?.length !== 1) return null;
  const value = values[0]!;
  return value.length <= MAX_IDENTITY_VALUE_BYTES && PRINTABLE_ASCII.test(value) && value.trim() === value ? value : null;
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
  const allowed = [...config.allowedGroups];
  return request => {
    // The socket peer is the whole trust boundary; forwarded IPs and the Host header are never consulted.
    const peer = peerAddress(request.socket.remoteAddress);
    if (!peer || !proxies.check(peer.address, peer.type)) return { kind: 'unauthenticated' };
    if (single(request, 'remote-kind') !== 'human' || single(request, 'remote-issuer') !== config.issuer) return { kind: 'unauthenticated' };
    const subject = single(request, 'remote-user'); const session = single(request, 'remote-session');
    if (!subject || !session) return { kind: 'unauthenticated' };
    const groups = parseGroups(request.headersDistinct['remote-groups']);
    if (!groups) return { kind: 'unauthenticated' };
    if (!allowed.some(group => groups.includes(group))) return { kind: 'not_allowed' };
    return { kind: 'admitted', operator: { subject, session, principal: `human:${subject}`, name: decodeDisplayName(request.headersDistinct['remote-name']), groups } };
  };
}
