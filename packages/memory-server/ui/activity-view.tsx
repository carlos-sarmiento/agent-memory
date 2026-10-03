import { VStack, HStack } from '@astryxdesign/core/Stack';
import { Heading, Text } from '@astryxdesign/core/Text';
import { List, ListItem } from '@astryxdesign/core/List';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import type { DreamActivityResponse, DreamActivityRun } from '../src/dream-activity-types.js';
import { activityTime, activityOutcome } from './activity-format.js';

export function DreamActivityView({ activity, onChanges }: { activity: DreamActivityResponse; onChanges: (run: DreamActivityRun) => void }) {
  const { schedule, latest_occurrence: occurrence, runs } = activity;
  const occurrenceOutcome = occurrence?.state === 'running' ? { label: 'Completion not recorded', variant: 'warning' as const } : activityOutcome(occurrence?.state ?? 'unknown');
  const live = schedule.running ? 'Running now' : schedule.queued ? 'Queued' : schedule.enabled ? 'Idle · dreaming enabled' : 'Dreaming disabled';
  return <VStack gap={4}>
    <HStack gap={2} vAlign="center"><StatusDot variant={schedule.running || schedule.queued ? 'warning' : schedule.enabled ? 'accent' : 'neutral'} label={live} isPulsing={schedule.running} /><Text>{live}</Text></HStack>
    <Text type="supporting" color="secondary">Current configured schedule: {schedule.frequency ?? 'Not configured'} · {schedule.timezone ?? 'Timezone not configured'}</Text>
    <Text type="supporting" color="secondary">Automatic and manually requested dreams are shown here, independently of maintenance jobs. Current state refreshes every 15 seconds while Operations is visible.</Text>
    {occurrence && <List density="compact" header={<Heading level={3}>Latest scheduled occurrence</Heading>}>
      <ListItem label={'Scheduled for ' + activityTime(occurrence.scheduled_at, occurrence.timezone)} description={'Recorded schedule: ' + (occurrence.frequency ?? 'Not recorded') + ' · ' + (occurrence.timezone ?? 'Timezone not recorded; times shown in UTC') + ' · Started ' + activityTime(occurrence.started_at, occurrence.timezone) + (occurrence.completed_at ? ' · Completed ' + activityTime(occurrence.completed_at, occurrence.timezone) : ' · Completion not recorded; check the live state above')} endContent={<HStack gap={2} vAlign="center"><StatusDot variant={occurrenceOutcome.variant} label={occurrenceOutcome.label} /><Text type="supporting">{occurrenceOutcome.label}</Text></HStack>} />
    </List>}
    <List density="compact" hasDividers header={<Heading level={3}>Recent dream runs for {activity.agent_id}</Heading>}>
      {runs.length ? runs.map(run => {
        const outcome = activityOutcome(run.state, run.file_count);
        const description = ['Started ' + activityTime(run.started_at, schedule.timezone), 'Completed ' + activityTime(run.completed_at, schedule.timezone), run.file_count + ' changed files', run.applied + ' applied', run.degraded ? run.degraded + ' degraded' : null, run.reason].filter(Boolean).join(' · ');
        return <ListItem key={run.id} label={(run.trigger === 'scheduled' ? 'Automatic dream' : 'Manual dream') + ' · ' + activityTime(run.completed_at, schedule.timezone)} description={description} endContent={<HStack gap={2} vAlign="center" wrap="wrap"><StatusDot variant={outcome.variant} label={outcome.label} /><Text type="supporting">{outcome.label}</Text>{run.run_id && run.local_date && run.file_count > 0 && <Button label="View changes" variant="ghost" size="sm" onClick={() => onChanges(run)} />}</HStack>} />;
      }) : <EmptyState title="No dream run history recorded" description="This is missing history, not proof that dreaming never ran. The latest scheduler record, when available, is shown above." isCompact />}
    </List>
    {runs.some(run => run.state === 'unknown') && <Text type="supporting" color="secondary">Entries marked “Outcome not recorded” contain saved changes but no recorded execution outcome. Saved changes alone do not establish success or failure.</Text>}
  </VStack>;
}
