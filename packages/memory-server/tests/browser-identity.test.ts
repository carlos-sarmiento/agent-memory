import { describe, expect, it } from 'vitest';
import { decodeDisplayName, parseGroups, peerAddress } from '../src/browser-identity.js';

describe('forward-auth gateway header parsing', () => {
  it('parses Remote-Groups strictly', () => {
    expect(parseGroups([''])).toEqual([]);
    expect(parseGroups(['admins'])).toEqual(['admins']);
    expect(parseGroups(['zeta,admins,team.ops:read-1'])).toEqual(['zeta', 'admins', 'team.ops:read-1']);
    expect(parseGroups([Array.from({ length: 32 }, (_, index) => `g${index}`).join(',')])).toHaveLength(32);
    for (const values of [undefined, [], ['admins', 'admins'], ['', ''], ['admins,'], [',admins'], ['a,,b'], ['admins, users'], ['admins,admins'], ['bad group'], ['grüppe'], ['a'.repeat(65)], [Array.from({ length: 33 }, (_, index) => `g${index}`).join(',')]]) {
      expect(parseGroups(values), JSON.stringify(values)).toBeNull();
    }
  });

  it('decodes Remote-Name strictly and treats unusable names as absent', () => {
    expect(decodeDisplayName([encodeURIComponent('Carlos Sarmiento Ñandú 漢字')])).toBe('Carlos Sarmiento Ñandú 漢字');
    expect(decodeDisplayName(['Ada%20Lovelace'])).toBe('Ada Lovelace');
    expect(decodeDisplayName(['a+b'])).toBe('a+b'); // + is not a space
    expect(decodeDisplayName(['%3Cscript%3E'])).toBe('<script>'); // display text; the renderer escapes it
    expect(decodeDisplayName(['a'.repeat(256)])).toBe('a'.repeat(256));
    for (const values of [undefined, [], [''], ['Ada', 'Ada'], ['a'.repeat(257)], ['%'], ['%4'], ['%zz'], ['100%'], ['%FF'], ['%C3'], ['%C0%AF'], ['Ada%0ALovelace'], ['%07'], ['%7F'], ['Ada Lovelace'], ['Ñ'], ['%20Ada']]) {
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
