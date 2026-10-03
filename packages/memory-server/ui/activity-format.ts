export function activityTime(value: string | null | undefined, timezone?: string | null): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Time not recorded';
  const date = new Date(value);
  try {
    return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short', ...(timezone ? { timeZone: timezone } : {}) }).format(date);
  } catch { return date.toISOString() + ' (UTC; recorded timezone unavailable)'; }
}
export function activityOutcome(state: string, fileCount?: number): { label: string; variant: 'success' | 'warning' | 'error' | 'neutral' } {
  if (state === 'succeeded') return { label: fileCount === 0 ? 'Succeeded · no memory changes' : 'Succeeded', variant: 'success' };
  if (state === 'failed') return { label: 'Failed', variant: 'error' };
  if (state === 'deferred') return { label: 'Deferred', variant: 'warning' };
  if (state === 'running') return { label: 'Running', variant: 'warning' };
  return { label: 'Outcome not recorded', variant: 'neutral' };
}
export function maintenanceLabel(operation: string): string {
  return ({ snapshot: 'Save memory checkpoint', import: 'Import existing memory', reindex: 'Rebuild search index', dream: 'Manually requested dream' } as Record<string, string>)[operation] ?? operation;
}
export function maintenanceDescription(job: { operation: string; created_at: string; completed_at?: string | null; error?: string; result?: { reason?: string } }): string {
  const purpose = ({ snapshot: 'Record curated memory in local Git history', import: 'Copy existing Markdown into memory', reindex: 'Refresh the search index from stored memory', dream: 'Operator/API-requested dream; automatic dreams are listed above' } as Record<string, string>)[job.operation];
  return [purpose, 'Requested ' + activityTime(job.created_at), job.completed_at ? 'Completed ' + activityTime(job.completed_at) : null, job.error ?? job.result?.reason].filter(Boolean).join(' · ');
}
