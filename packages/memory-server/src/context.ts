import { artifactEntries, sha256, type NoteDocument, type NoteRepository } from '@oripoto/memory-core';

function calendarDay(timezone: string, now: Date) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const pick = (type: string) => parts.find(part => part.type === type)!.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function trustedBody(note: NoteDocument): string {
  const trusted = (origin: string) => origin === 'owner' || origin === 'agent';
  const entryDaily = /^memory[/][0-9]{4}-[0-9]{2}-[0-9]{2}[.]md$/.test(note.path) && note.entryArtifact;
  if (note.path !== 'MEMORY.md' && !entryDaily) return trusted(note.metadata.provenance.originClass) ? note.body : '';
  return artifactEntries(note.path, note.body).filter(entry => note.entries.some(metadata =>
    metadata.key === entry.key && metadata.text_hash === entry.text_hash && trusted(metadata.provenance.originClass),
  )).map(entry => entry.text).join('\n\n');
}

/** One immutable self-only view with independent curated and daily budgets. */
export function buildContext(params: { notes: NoteRepository; agent: string; timezone?: string; maxChars?: number; now?: Date }) {
  const now = params.now ?? new Date();
  const today = calendarDay(params.timezone ?? 'America/Chicago', now);
  const yesterday = new Date(Date.parse(today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  const total = Math.min(12000, Math.max(0, Math.floor(params.maxChars ?? 12000)));
  const curatedBudget = Math.min(8000, total);
  const snapshot = params.notes.store.snapshot();
  const documents = new Map(params.notes.list(params.agent, snapshot).documents.map(note => [note.path, note]));
  const revisions: unknown[] = [];
  let truncated = false;
  const render = (paths: string[], budget: number) => {
    let text = '';
    for (const path of paths) {
      const note = documents.get(path);
      if (!note) continue;
      const body = trustedBody(note);
      revisions.push([path, note.revision, sha256(body)]);
      if (body) text += `\n[Memory from ${params.agent}: ${path}; revision ${note.revision}]\n${body}\n`;
    }
    const points = Array.from(text);
    if (points.length <= budget) return text;
    truncated = true;
    const marker = Array.from('\n[Memory truncated]\n');
    if (budget < marker.length) return marker.slice(0, budget).join('');
    return points.slice(0, budget - marker.length).join('') + marker.join('');
  };
  const dailyPaths = (date: string) => {
    const canonical = `memory/${date}.md`;
    const prefix = `memory/${date}-`;
    return [...documents.keys()].filter(path => path === canonical ||
      (path.startsWith(prefix) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]md$/.test(path.slice(prefix.length))))
      .sort((a, b) => a === canonical ? -1 : b === canonical ? 1 :
        documents.get(b)!.metadata.created_at.localeCompare(documents.get(a)!.metadata.created_at) || a.localeCompare(b));
  };
  const text = render(['MEMORY.md'], curatedBudget) + render([...dailyPaths(today), ...dailyPaths(yesterday)], Math.min(4000, total - curatedBudget));
  return { agent_id: params.agent, text, truncated, revision: sha256(JSON.stringify(revisions)), generated_at: now.toISOString() };
}
