import { expect, it } from 'vitest';
import { DEFAULT_OWNER_NAMESPACE as OWNER, scopeForOwner, assertOwnerFactWrite, requestTargetsOwner } from '../src/owner.js';

it('narrows ungranted all-scope without treating the owner namespace as an identity', () => {
  expect(OWNER).toBe('owner');
  const registered = ['a', OWNER, 'b'];
  expect(scopeForOwner('all', registered, false)).toEqual(['a', 'b']);
  expect(scopeForOwner('all', registered, true)).toBe('all');
  expect(scopeForOwner('self', registered, false)).toBe('self');
  expect(scopeForOwner(undefined, registered, false)).toBeUndefined();
  expect(() => scopeForOwner([OWNER], registered, false)).toThrow();
  expect(scopeForOwner([OWNER], registered, true)).toEqual([OWNER]);
  expect(() => scopeForOwner('all', [OWNER], false)).toThrow();
});

it('protects a configured owner namespace instead of the default', () => {
  const registered = ['a', 'personal', 'owner'];
  expect(scopeForOwner('all', registered, false, 'personal')).toEqual(['a', 'owner']);
  expect(() => scopeForOwner(['personal'], registered, false, 'personal')).toThrow();
  expect(scopeForOwner(['owner'], registered, false, 'personal')).toEqual(['owner']);
  const body = (value: unknown) => Buffer.from(JSON.stringify(value));
  expect(requestTargetsOwner('POST', '/v1/get', new URLSearchParams(), body({ agent: 'personal' }), 'personal')).toBe(true);
  expect(requestTargetsOwner('POST', '/v1/get', new URLSearchParams(), body({ agent: 'owner' }), 'personal')).toBe(false);
  expect(requestTargetsOwner('GET', '/v1/context', new URLSearchParams('agent=personal'), Buffer.alloc(0), 'personal')).toBe(true);
});

it('restricts every owner write to service-named fact-note creation', () => {
  expect(() => assertOwnerFactWrite({ operation: 'create' })).not.toThrow();
  for (const request of [
    { operation: 'append' as const },
    { operation: 'replace' as const },
    { operation: 'create' as const, path: 'MEMORY.md' },
    { operation: 'create' as const, id: 'chosen' },
  ]) expect(() => assertOwnerFactWrite(request)).toThrow();
});
