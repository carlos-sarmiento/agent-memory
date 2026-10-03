/**
 * Pure transport contract for the per-agent dream activity API
 * (GET /ui/api/agents/:agent/activity). This file intentionally contains no
 * runtime imports so the UI TypeScript project can include it without pulling
 * the server implementation into the client project.
 */
export type DreamActivityOutcome = 'succeeded' | 'failed' | 'deferred';
export type DreamActivityState = DreamActivityOutcome | 'unknown';
export type DreamActivityTrigger = 'scheduled' | 'manual';

export interface DreamActivityLiveRun {
  state: DreamActivityOutcome;
  attempts: number;
  candidates: number;
  applied: number;
  degraded: number;
  run_id: string | null;
  reason: string | null;
}

export interface DreamActivityLive {
  enabled: boolean;
  running: boolean;
  queued: boolean;
  last_run: DreamActivityLiveRun | null;
}

export interface DreamActivityRun {
  id: string;
  trigger: DreamActivityTrigger;
  scheduled_at: string | null;
  started_at: string;
  completed_at: string;
  state: DreamActivityState;
  attempts: number | null;
  candidates: number;
  applied: number;
  degraded: number;
  file_count: number;
  /** Agent-local date from the associated manifest; null when no manifest exists. */
  local_date: string | null;
  run_id: string | null;
  reason: string | null;
}

export interface DreamActivitySchedule {
  enabled: boolean;
  running: boolean;
  queued: boolean;
  /** Current configured frequency (agent override + global fallback); null when dreaming is unconfigured. */
  frequency: string | null;
  /** Current configured timezone; null when dreaming is unconfigured. */
  timezone: string | null;
}

export interface DreamActivityLatestOccurrence {
  trigger: 'scheduled';
  scheduled_at: string;
  local_key: string;
  started_at: string;
  completed_at: string | null;
  state: 'running' | DreamActivityOutcome;
  /** Frequency recorded at run time; may differ from the current configured schedule. */
  frequency: string | null;
  /** Timezone recorded at run time; may differ from the current configured schedule. */
  timezone: string | null;
}

export interface DreamActivityResponse {
  agent_id: string;
  schedule: DreamActivitySchedule;
  last_run: DreamActivityLiveRun | null;
  latest_occurrence: DreamActivityLatestOccurrence | null;
  runs: DreamActivityRun[];
}
