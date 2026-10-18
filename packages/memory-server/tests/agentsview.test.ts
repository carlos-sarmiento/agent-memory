import { expect, it } from 'vitest';
import { AgentsViewSource } from '../src/agentsview.js';

it('reads only the configured agent machine and projects interactive conversation rows', async () => {
  const seen: URL[] = [];
  const source = new AgentsViewSource({ baseUrl: 'https://agentsview.test', machines: { nova: 'host-nova' }, lookbackDays: 30, fetch: async input => {
    const url = new URL(String(input)); seen.push(url);
    if (url.pathname === '/api/v1/sessions') return Response.json({ sessions: [{ id: 'deepseek-harness:remote', source_session_id: 'remote', started_at: null, ended_at: '2026-09-14T00:00:04.000Z' }] });
    return Response.json({ messages: [
      { id: 10, ordinal: 0, role: 'user', content: 'Keep this preference.', timestamp: '2026-09-14T00:00:01.000Z', is_system: true, source_type: 'chat-authenticated-input', source_subtype: 'chat-human' },
      { id: 11, ordinal: 1, role: 'user', content: 'Injected runtime context.', timestamp: '2026-09-14T00:00:02.000Z', is_system: true, source_type: 'plugin' },
      { id: 12, ordinal: 2, role: 'assistant', content: 'I will remember it.', timestamp: '', is_system: false },
    ], count: 3, first_ordinal: 0, last_ordinal: 2 });
  } });
  const sessions = await source.load('nova', new Date('2026-09-15T00:00:00.000Z'), new AbortController().signal);
  expect(seen[0]!.searchParams.get('machine')).toBe('host-nova');
  expect(seen[0]!.searchParams.get('agent')).toBe('deepseek-harness');
  expect(sessions).toHaveLength(1); expect(sessions[0]).toMatchObject({ sessionId: 'remote', acknowledgedSeq: 2 });
  expect(sessions[0]!.events[0]).toMatchObject({ role: 'user', origin_class: 'owner', text: 'Keep this preference.' });
  expect(sessions[0]!.events[1]).toMatchObject({ skipped_reason: 'generated' });
  expect(sessions[0]!.events[2]).toMatchObject({ role: 'assistant', origin_class: 'agent', time: '2026-09-14T00:00:04.000Z' });
});

it('sends the configured bearer token, and no credentials without one', async () => {
  const seen: Array<string | null> = [];
  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get('authorization'));
    return new URL(String(input)).pathname === '/api/v1/sessions' ? Response.json({ sessions: [] }) : Response.json({ messages: [], count: 0 });
  };
  const now = new Date('2026-09-15T00:00:00.000Z');
  await new AgentsViewSource({ baseUrl: 'https://history.test', machines: { nova: 'host-nova' }, lookbackDays: 2, token: 'secret-token', fetch: respond }).load('nova', now, new AbortController().signal);
  await new AgentsViewSource({ baseUrl: 'https://history.test', machines: { nova: 'host-nova' }, lookbackDays: 2, fetch: respond }).load('nova', now, new AbortController().signal);
  expect(seen).toEqual(['Bearer secret-token', null]);
});
