import { describe, expect, it } from 'vitest';
import { DEFAULT_HEADERS, decodeDisplayName, parseGroups, peerAddress, resolveHeaders } from '../src/browser-identity.js';

describe('forward-auth gateway header parsing', () => {
  it('defaults to the Remote-* header names', () => {
    expect(DEFAULT_HEADERS).toEqual({ user: 'Remote-User', email: 'Remote-Email', name: 'Remote-Name', groups: 'Remote-Groups', group_separator: ',' });
    expect(resolveHeaders({ user: 'X-Forwarded-User', email: 'none' })).toEqual({ ...DEFAULT_HEADERS, user: 'X-Forwarded-User', email: 'none' });
  });

  it('parses the groups header strictly, trimming and dropping repeats', () => {
    expect(parseGroups([''])).toEqual([]);
    expect(parseGroups(['  '])).toEqual([]);
    expect(parseGroups(['admins'])).toEqual(['admins']);
    expect(parseGroups(['zeta,admins,team.ops:read-1'])).toEqual(['zeta', 'admins', 'team.ops:read-1']);
    expect(parseGroups(['admins, users,admins'])).toEqual(['admins', 'users']);
    expect(parseGroups(['admins|users'], '|')).toEqual(['admins', 'users']);
    expect(parseGroups(['admins users'], ' ')).toEqual(['admins', 'users']);
    expect(parseGroups([Array.from({ length: 32 }, (_, index) => 'g' + index).join(',')])).toHaveLength(32);
    for (const values of [undefined, [], ['admins', 'admins'], ['', ''], ['admins,'], [',admins'], ['a,,b'], ['bad group'], ['admins|users'], ['grüppe'], ['a'.repeat(65)], [Array.from({ length: 33 }, (_, index) => 'g' + index).join(',')], ['a,'.repeat(2100)]]) {
      expect(parseGroups(values), JSON.stringify(values)).toBeNull();
    }
  });

  it('decodes the display name and treats unusable names as absent', () => {
    expect(decodeDisplayName([encodeURIComponent('Ada Lovelace Ñandú 漢字')])).toBe('Ada Lovelace Ñandú 漢字');
    // Plain UTF-8, as Node hands it over (latin1, one character per byte).
    expect(decodeDisplayName([Buffer.from('Ada Ñandú', 'utf8').toString('latin1')])).toBe('Ada Ñandú');
    expect(decodeDisplayName(['Ada%20Lovelace'])).toBe('Ada Lovelace');
    expect(decodeDisplayName(['Ada Lovelace'])).toBe('Ada Lovelace');
    expect(decodeDisplayName(['a+b'])).toBe('a+b'); // + is not a space
    expect(decodeDisplayName(['100%'])).toBe('100%'); // not percent-encoded: kept as sent
    expect(decodeDisplayName(['%3Cscript%3E'])).toBe('<script>'); // display text; the renderer escapes it
    expect(decodeDisplayName(['a'.repeat(256)])).toBe('a'.repeat(256));
    for (const values of [undefined, [], [''], ['Ada', 'Ada'], ['a'.repeat(257)], ['\xff'], ['Ada%0ALovelace'], ['%07'], ['%7F'], ['%20Ada'], [' Ada']]) {
      expect(decodeDisplayName(values), JSON.stringify(values)).toBeNull();
    }
  });

  it('unmaps IPv4-mapped socket peers and rejects non-addresses', () => {
    expect(peerAddress('::ffff:127.0.0.1')).toEqual({ address: '127.0.0.1', type: 'ipv4' });
    expect(peerAddress('192.0.2.10')).toEqual({ address: '192.0.2.10', type: 'ipv4' });
    expect(peerAddress('fd00::2')).toEqual({ address: 'fd00::2', type: 'ipv6' });
    for (const value of [undefined, '', 'reverse-proxy', '192.0.2.0/24']) expect(peerAddress(value)).toBeNull();
  });
});
