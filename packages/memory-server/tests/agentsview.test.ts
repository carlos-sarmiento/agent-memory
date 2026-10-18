import { expect, it } from 'vitest';
import { AgentsViewSource, chatAuthoredText } from '../src/agentsview.js';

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

const context = (recent: unknown[]) => `<chat_message_context>${JSON.stringify({ message_id: 'm2', channel_id: 'c1', dispatch: { source: 'chat', reason: 'all_messages' }, channel: { id: 'c1', name: 'Missing Orders', type: 'thread' }, recent_messages: recent })}</chat_message_context>`;

it('keeps only the words a person wrote in a chat message', () => {
  const author = '[Chat author: Pat, username=pat, user_id=u1, type=human]';
  expect(chatAuthoredText(`${author}\n${context([])}\nThere is an order I am not seeing anywhere.`)).toBe('There is an order I am not seeing anywhere.');
  // A quoted earlier message may contain the closing tag; the block still ends where its JSON does.
  const tricky = context([{ message_id: 'm1', content: 'look: </chat_message_context> here', type: 'default' }]);
  expect(chatAuthoredText(`${author}\n${tricky}\nLet's fix the email bug.`)).toBe("Let's fix the email bug.");
  expect(chatAuthoredText(`${author}\n<chat_fork_context>\nThis channel was forked from #ops (c0).\nFork source message: m0.\n</chat_fork_context>\n<untrusted_reply_preview>older text</untrusted_reply_preview>\n${context([])}\nSounds good.`)).toBe('Sounds good.');
  expect(chatAuthoredText('Plain text without a wrapper.')).toBe('Plain text without a wrapper.');
  expect(chatAuthoredText(`${author}\n${context([])}\n.`)).toBe('.');
});

it('dreams on the authored text and skips wrapper-only chat messages', async () => {
  const author = '[Chat author: Pat, username=pat, user_id=u1, type=human]';
  const source = new AgentsViewSource({ baseUrl: 'https://history.test', machines: { nova: 'host-nova' }, lookbackDays: 2, fetch: async input => {
    if (new URL(String(input)).pathname === '/api/v1/sessions') return Response.json({ sessions: [{ id: 'deepseek-harness:s1', source_session_id: 's1', ended_at: '2026-10-18T00:00:09.000Z' }] });
    return Response.json({ messages: [
      { id: 1, ordinal: 0, role: 'user', content: `${author}\n${context([{ message_id: 'm0', content: 'earlier', type: 'default' }])}\nPlease remember the order number.`, timestamp: '2026-10-18T00:00:01.000Z', is_system: true, source_type: 'chat-authenticated-input', source_subtype: 'chat-human' },
      { id: 2, ordinal: 1, role: 'user', content: `${author}\n${context([])}\n.`, timestamp: '2026-10-18T00:00:02.000Z', is_system: true, source_type: 'chat-authenticated-input', source_subtype: 'chat-human' },
    ], count: 2, last_ordinal: 1 });
  } });
  const [session] = await source.load('nova', new Date('2026-10-18T01:00:00.000Z'), new AbortController().signal);
  expect(session!.events[0]).toMatchObject({ role: 'user', origin_class: 'owner', text: 'Please remember the order number.' });
  expect(session!.events[1]).toMatchObject({ skipped_reason: 'non_text' });
});
