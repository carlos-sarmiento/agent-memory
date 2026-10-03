import { describe, expect, it } from 'vitest';
import { activityOutcome, activityTime, maintenanceDescription, maintenanceLabel } from '../ui/activity-format.js';

describe('dream activity presentation', () => {
  it('does not label legacy or missing outcomes as successful', () => {
    expect(activityOutcome('unknown')).toEqual({ label: 'Outcome not recorded', variant: 'neutral' });
    expect(activityOutcome('unexpected')).toEqual({ label: 'Outcome not recorded', variant: 'neutral' });
    expect(activityOutcome('failed').variant).toBe('error');
    expect(activityOutcome('deferred').variant).toBe('warning');
  });
  it('distinguishes successful no-change runs from absent activity', () => {
    expect(activityOutcome('succeeded', 0).label).toBe('Succeeded · no memory changes');
    expect(activityOutcome('succeeded', 1).label).toBe('Succeeded');
  });
  it('shows full dated timestamps in the recorded timezone', () => {
    const timestamp = '2026-10-03T02:01:02Z';
    const formatter = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short', timeZone: 'America/Chicago' });
    expect(activityTime(timestamp, 'America/Chicago')).toBe(formatter.format(new Date(timestamp)));
    expect(activityTime(null)).toBe('Time not recorded');
    expect(activityTime('not-a-date')).toBe('Time not recorded');
    expect(activityTime(timestamp, 'Invalid/Zone')).toContain('2026-10-03T02:01:02.000Z');
  });
  it('explains maintenance jobs and preserves dates even when they failed', () => {
    expect(maintenanceLabel('snapshot')).toBe('Save memory checkpoint');
    expect(maintenanceLabel('import')).toBe('Import existing memory');
    const description = maintenanceDescription({ operation: 'snapshot', created_at: '2026-09-15T10:00:00Z', completed_at: '2026-09-15T10:01:00Z', error: 'Operation interrupted by service restart' });
    expect(description).toContain('local Git history');
    expect(description).toContain('Requested');
    expect(description).toContain('Completed');
    expect(description).toContain('2026');
    expect(description).toContain('Operation interrupted');
    expect(maintenanceDescription({ operation: 'dream', created_at: '2026-10-03T02:00:00Z' })).toContain('automatic dreams are listed above');
  });
});
