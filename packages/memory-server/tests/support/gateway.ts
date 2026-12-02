import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import type { BrowserIdentityConfig } from '../../src/browser-identity.js';

/** Synthetic forward-auth gateway identity used by dashboard validation tests. */
export const DASHBOARD_HOST = 'memory.example.test';
export const DASHBOARD_ORIGIN = `https://${DASHBOARD_HOST}`;
export const ISSUER = 'https://id.example.test';
export const OPERATOR_SUBJECT = '00000000-0000-4000-8000-000000000001';

export function gatewayIdentity(overrides: Partial<BrowserIdentityConfig> = {}): BrowserIdentityConfig {
  return { host: DASHBOARD_HOST, issuer: ISSUER, trustedProxyIps: ['127.0.0.1'], allowedGroups: ['admins'], ...overrides };
}

export type HeaderValues = Record<string, string | string[] | undefined>;

/** Headers forward-auth gateway sends for a verified admin; an undefined override removes a header. */
export function operatorHeaders(overrides: HeaderValues = {}): HeaderValues {
  return {
    host: DASHBOARD_HOST, 'remote-kind': 'human', 'remote-issuer': ISSUER, 'remote-user': OPERATOR_SUBJECT,
    'remote-session': 'session-fingerprint-1', 'remote-groups': 'admins,superusers', ...overrides,
  };
}

export interface CallResult { status: number; headers: Record<string, string | string[] | undefined>; text: string; json<T = any>(): T }

/** Send a request with exact header control (Host override and repeated headers), unlike fetch. */
export function call(base: string, path: string, options: { method?: string; headers?: HeaderValues; body?: string } = {}): Promise<CallResult> {
  const url = new URL(path, base);
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) if (value !== undefined) headers[name] = value;
  if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body));
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: options.method ?? 'GET', headers, setHost: headers.host === undefined }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: response.statusCode!, headers: response.headers, text, json: () => JSON.parse(text) }); });
      response.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
}

/**
 * Send raw header lines and return the response status. Use this instead of `call` when a request must
 * omit a header Node's client insists on adding (Host) or repeat one it refuses to repeat.
 */
export function rawStatus(base: string, headerLines: string[], path = '/ui/api/status', protocol = 'HTTP/1.1'): Promise<number> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname, () => socket.end(`GET ${path} ${protocol}\r\n${headerLines.join('\r\n')}\r\nconnection: close\r\n\r\n`));
    let received = '';
    socket.on('data', chunk => { received += chunk.toString('latin1'); });
    socket.on('end', () => resolve(Number(/^HTTP\/\d(?:\.\d)? (\d{3})/.exec(received)?.[1] ?? 0)));
    socket.on('error', reject);
  });
}
