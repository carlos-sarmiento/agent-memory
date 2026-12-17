import { describe, expect, it } from 'vitest';
import { createCsrfTokens } from '../src/csrf.js';

describe('CSRF tokens', () => {
  const binding = { origin: 'https://memory.example.test', subject: 'subject-a' };

  it('binds a token to the origin, the user and its expiry', () => {
    let clock = 1_800_000_000_000;
    const csrf = createCsrfTokens({ key: Buffer.alloc(32, 1), now: () => clock });
    const { token } = csrf.issue(binding);
    expect(token).toMatch(/^v2\.\d+\.[A-Za-z0-9_-]{43}$/);
    expect(csrf.verify(binding, token)).toBe(true);
    for (const field of ['origin', 'subject'] as const) expect(csrf.verify({ ...binding, [field]: binding[field] + 'x' }, token), field).toBe(false);
    // Fields are not concatenated ambiguously.
    expect(csrf.verify({ origin: 'https://memory.example.testsubject-a', subject: '' }, token)).toBe(false);
    expect(csrf.verify(binding, undefined)).toBe(false);
    expect(csrf.verify(binding, token.replace(/^v2\./, 'v1.'))).toBe(false);
    expect(createCsrfTokens({ key: Buffer.alloc(32, 2), now: () => clock }).verify(binding, token)).toBe(false);
    clock += 60 * 60 * 1000 - 1000; expect(csrf.verify(binding, token)).toBe(true);
    clock += 1000; expect(csrf.verify(binding, token)).toBe(false);
  });

  it('refuses short keys', () => {
    expect(() => createCsrfTokens({ key: Buffer.alloc(16) })).toThrow();
  });
});
