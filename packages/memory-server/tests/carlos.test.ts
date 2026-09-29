import { expect, it } from 'vitest';
import { CARLOS_AGENT_ID, scopeForCarlos, assertCarlosFactWrite } from '../src/carlos.js';

it('narrows ungranted all-scope without treating carlos as an owner identity', () => {
  const registered = ['a', CARLOS_AGENT_ID, 'b'];
  expect(scopeForCarlos('all', registered, false)).toEqual(['a', 'b']);
  expect(scopeForCarlos('all', registered, true)).toBe('all');
  expect(scopeForCarlos('self', registered, false)).toBe('self');
  expect(scopeForCarlos(undefined, registered, false)).toBeUndefined();
  expect(() => scopeForCarlos([CARLOS_AGENT_ID], registered, false)).toThrow();
  expect(scopeForCarlos([CARLOS_AGENT_ID], registered, true)).toEqual([CARLOS_AGENT_ID]);
  expect(() => scopeForCarlos('all', [CARLOS_AGENT_ID], false)).toThrow();
});

it('restricts every Carlos write to service-named fact-note creation', () => {
  expect(() => assertCarlosFactWrite({ operation: 'create' })).not.toThrow();
  for (const request of [
    { operation: 'append' as const },
    { operation: 'replace' as const },
    { operation: 'create' as const, path: 'MEMORY.md' },
    { operation: 'create' as const, id: 'chosen' },
  ]) expect(() => assertCarlosFactWrite(request)).toThrow();
});
