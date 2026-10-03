import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { Theme } from '@astryxdesign/core/theme';
import { AppShell } from '@astryxdesign/core/AppShell';
import { Banner } from '@astryxdesign/core/Banner';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Toolbar } from '@astryxdesign/core/Toolbar';
import { useResource, type ResourcePhase } from './use-resource.js';
import { DreamActivityView } from './activity-view.js';
import { maintenanceLabel, maintenanceDescription } from './activity-format.js';
import type { DreamActivityResponse } from '../src/dream-activity-types.js';
import { TopNav, TopNavHeading } from '@astryxdesign/core/TopNav';
import { Layout, LayoutContent, LayoutHeader, LayoutPanel } from '@astryxdesign/core/Layout';
import { VStack, HStack, StackItem } from '@astryxdesign/core/Stack';
import { Grid } from '@astryxdesign/core/Grid';
import { Card } from '@astryxdesign/core/Card';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Button } from '@astryxdesign/core/Button';
import { Link } from '@astryxdesign/core/Link';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Badge } from '@astryxdesign/core/Badge';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Selector } from '@astryxdesign/core/Selector';
import { List, ListItem } from '@astryxdesign/core/List';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Markdown } from '@astryxdesign/core/Markdown';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { DateInput } from '@astryxdesign/core/DateInput';
import type { ISODateString } from '@astryxdesign/core/Calendar';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { CodeBlock } from '@astryxdesign/core/CodeBlock';
import { lineDiff, renderUnifiedDiff } from './line-diff.js';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { ArrowLeftIcon, ArrowPathIcon, CircleStackIcon, ClockIcon, DocumentDuplicateIcon, MoonIcon } from '@heroicons/react/24/outline';

interface NoteSummary { path: string; id: string; tags: string[]; updated_at: string; lines: number }
interface NoteDetail { agent_id: string; path: string; content: string; revision: string; tags: string[] }
interface Job { id: string; operation: string; state: 'queued'|'running'|'succeeded'|'failed'; created_at: string; completed_at?: string|null; error?: string; result?: { reason?: string } }
interface FileDelta { path: string; operation: 'added'|'modified'|'deleted'; before: string|null; after: string|null }
interface DreamRun { run_id: string; agent: string; trigger: 'scheduled'|'manual'; scheduled_at: string|null; started_at: string; completed_at: string; local_date: string; candidates: number; applied: number; degraded: number; file_count: number; files?: FileDelta[] }
interface ChangeHistory { agent_id: string; date: string|null; dates: string[]; runs: DreamRun[]; files: FileDelta[] }
interface ServiceStatus {
  ready: boolean; agents: string[]; index: { ready?: boolean; documents?: number } | null;
  dreaming: Record<string, { enabled?: boolean; running?: boolean }>;
  scheduler: { enabled?: boolean; last_error?: string|null } | null;
  snapshots: { enabled?: boolean; last_error?: string|null } | null;
  reconciliation: { last_error?: string|null; diagnostics?: unknown[] };
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/ui/api${path}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const value = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(value.error?.message ?? 'Request failed');
  return value;
}
function encodePath(path: string) {
  const bytes = new TextEncoder().encode(path); let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function health(enabled: boolean|undefined, error: string|null|undefined) {
  if (error) return { variant: 'error' as const, label: 'Attention' };
  if (enabled === false) return { variant: 'neutral' as const, label: 'Disabled' };
  return { variant: 'accent' as const, label: 'Configured' };
}
const isoDate = (value: string|undefined) => value as ISODateString|undefined;

function Metric({ label, value, state }: { label: string; value: string; state: { variant: 'success'|'warning'|'error'|'neutral'|'accent'; label: string } }) {
  return <Card padding={4}>
    <VStack gap={4}>
      <HStack gap={2} vAlign="center"><StatusDot variant={state.variant} label={state.label} /><Text type="supporting">{label}</Text></HStack>
      <Text>{value}</Text>
      <Text type="supporting" color="secondary">{state.label}</Text>
    </VStack>
  </Card>;
}

function ResourceFeedback({ phase, error, label, retry }: { phase: ResourcePhase; error: string; label: string; retry: () => void }) {
  if (phase === 'pending') return <Spinner label={'Loading ' + label} />;
  if (phase === 'error') return <Banner status="error" title={'Could not load ' + label} description={error} endContent={<Button label={'Retry ' + label} variant="secondary" size="sm" onClick={retry} />} />;
  return null;
}

function DifferencePane({ delta, compact }: { delta: FileDelta; compact: boolean }) {
  const [mode, setMode] = useState('diff');
  const difference = useMemo(() => lineDiff(delta.before, delta.after), [delta.before, delta.after]);
  return <VStack gap={3}>
    <SegmentedControl label="Difference presentation" value={mode} onChange={setMode} layout="fill" size="sm">
      <SegmentedControlItem value="diff" label="Line changes" />
      <SegmentedControlItem value="original" label="Before and after" />
    </SegmentedControl>
    <Text type="supporting" color="secondary">{difference.added} added · {difference.removed} removed. + marks green additions; − marks red removals.</Text>
    {!difference.complete && <Banner status="warning" title="Large change" description="The comparison exceeded its detailed work budget. The changed region is shown as a replacement; full before and after text remains available." />}
    {mode === 'diff' ? (difference.hunks.length ? <List density="compact" hasDividers={false} aria-label="Memory line changes" header={<Heading level={3}>Memory line changes</Heading>}>{renderUnifiedDiff(difference).split(String.fromCharCode(10)).map((line, index) => <ListItem key={index} label={<Text type="code" color="inherit" style={{color: line.startsWith('+') ? 'var(--color-text-green)' : line.startsWith('-') ? 'var(--color-text-red)' : line.startsWith('@@') || line === '...' ? 'var(--color-text-secondary)' : 'var(--color-text-primary)', whiteSpace:'pre-wrap', overflowWrap:'anywhere'}}>{line || ' '}</Text>} />)}</List> : <EmptyState title="No line changes" description="The two versions have the same normalized lines." isCompact />) : <Grid columns={compact ? 1 : {minWidth:320, max:2, repeat:'fit'}} gap={4}>
      <VStack gap={2}><Heading level={3}>Before</Heading><CodeBlock code={delta.before ?? '∅ — file absent'} language="markdown" title="Earlier curated memory" width="100%" isWrapped container="section" /></VStack>
      <VStack gap={2}><Heading level={3}>After</Heading><CodeBlock code={delta.after ?? '∅ — file absent'} language="markdown" title="Later curated memory" width="100%" isWrapped container="section" /></VStack>
    </Grid>}
  </VStack>;
}

function App() {
  const [agent, setAgent] = useState('');
  const [view, setView] = useState('memory');
  const [filter, setFilter] = useState('');
  const [selectedPath, setSelectedPath] = useState('');
  const [changeDate, setChangeDate] = useState('');
  const [changeMode, setChangeMode] = useState('daily');
  const [selectedRun, setSelectedRun] = useState('');
  const [selectedDelta, setSelectedDelta] = useState('');
  const [mobilePane, setMobilePane] = useState<'list'|'detail'>('list');
  const [message, setMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [accessError, setAccessError] = useState('');
  const [busy, setBusy] = useState(false);
  const selectedAgent = useRef('');
  const initializedAgent = useRef(false);
  const [actionScope, setActionScope] = useState<'service' | 'agent'>('service');
  const actionPending = useRef(false);
  const actionEpoch = useRef(0);
  const backFocus = useRef(false);
  const compact = useMediaQuery('(max-width: 76em)');
  const previousCompact = useRef(compact);
  const statusResource = useResource<ServiceStatus>('/status', signal => api('/status', { signal }), true);
  const status = statusResource.data;
  // Revocation removes context during render, not one effect/frame later.
  const availableAgents = (status?.agents ?? []).filter(name => !accessError || name !== 'carlos');
  const owner = availableAgents.includes(agent) ? agent : '';
  const base = owner ? '/agents/' + encodeURIComponent(owner) : '';
  const notesUrl = base ? base + '/notes' : null;
  const notesResource = useResource<{notes: NoteSummary[]}>(notesUrl, signal => api(notesUrl!, { signal }));
  const notes = notesResource.data?.notes ?? [];
  const noteUrl = base && selectedPath && view === 'memory' ? base + '/notes/' + encodePath(selectedPath) : null;
  const noteResource = useResource<NoteDetail>(noteUrl, signal => api(noteUrl!, { signal }));
  const note = noteResource.data;
  const historyUrl = base && view === 'changes' ? base + '/changes' + (changeDate ? '/' + changeDate : '') : null;
  const historyResource = useResource<ChangeHistory>(historyUrl, signal => api(historyUrl!, { signal }));
  const history = historyResource.data;
  useEffect(() => { if (!changeDate && history?.date) setChangeDate(history.date); }, [history, changeDate]);
  const runId = selectedRun || history?.runs[0]?.run_id || '';
  const dreamUrl = base && view === 'changes' && changeMode === 'dream' && runId ? base + '/dreams/' + runId : null;
  const dreamResource = useResource<DreamRun>(dreamUrl, signal => api(dreamUrl!, { signal }));
  const dream = dreamResource.data;
  const jobsUrl = status ? '/jobs' + (owner ? '?agent=' + encodeURIComponent(owner) : '') : null;
  const jobsResource = useResource<{jobs: Job[]}>(jobsUrl, signal => api(jobsUrl!, { signal }), true);
  const jobs = jobsResource.data?.jobs ?? [];
  const activityUrl = base && view === 'operations' ? base + '/activity' : null;
  const activityResource = useResource<DreamActivityResponse>(activityUrl, signal => api(activityUrl!, { signal }), true);
  const activity = activityResource.data;
  const selectAgent = (next: string) => {
    if (selectedAgent.current === next) return;
    selectedAgent.current = next; actionEpoch.current++;
    setAgent(next); setSelectedPath(''); setFilter(''); setChangeDate('');
    setSelectedRun(''); setSelectedDelta(''); setMobilePane('list');
    if (actionScope === 'agent') { setMessage(''); setActionError(''); }
    setAccessError('');
  };
  useEffect(() => {
    // Hide scoped data on status failure, but preserve the operator's context
    // for recovery. Never silently switch an initialized or denied workspace.
    if (statusResource.phase !== 'success' || !status || accessError) return;
    if (!initializedAgent.current && availableAgents.length) {
      initializedAgent.current = true; selectAgent(availableAgents[0] || '');
    } else if (selectedAgent.current && !availableAgents.includes(selectedAgent.current)) selectAgent('');
  }, [status, statusResource.phase, accessError]);
  useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) { statusResource.reload(); jobsResource.reload(); if (view === 'operations') activityResource.reload(); } }, 15000);
    return () => window.clearInterval(timer);
  }, [statusResource.reload, jobsResource.reload, activityResource.reload, view]);
  useEffect(() => {
    const failure = [notesResource, noteResource, historyResource, dreamResource, activityResource].find(resource => resource.phase === 'error');
    if (agent === 'carlos' && failure) {
      selectAgent(''); setAccessError(failure.error);
    }
  }, [agent, notesResource.error, noteResource.error, historyResource.error, dreamResource.error, activityResource.error]);
  useEffect(() => {
    if (!compact && view === 'memory' && !selectedPath && notes[0]) setSelectedPath(notes[0].path);
  }, [compact, view, selectedPath, notes]);
  useEffect(() => {
    if (!previousCompact.current && compact && selectedPath) setMobilePane('detail');
    previousCompact.current = compact;
  }, [compact, selectedPath]);
  useEffect(() => {
    if (mobilePane === 'list' && backFocus.current) {
      backFocus.current = false;
      document.getElementById(view === 'changes' ? 'changes-heading' : 'files-heading')?.focus();
    }
  }, [mobilePane, view]);
  const openNote = (path: string) => { setSelectedPath(path); if (compact) setMobilePane('detail'); };
  const run = async (operation: 'dream'|'reindex'|'snapshot') => {
    if (actionPending.current || !status?.ready) return;
    const current = actionEpoch.current;
    const serviceAction = operation !== 'dream';
    setActionScope(serviceAction ? 'service' : 'agent');
    actionPending.current = true; setBusy(true); setActionError(''); setMessage('');
    const body: Record<string,string> = { operation }; if (operation === 'dream') body.agent = owner;
    try {
      const result = await api<{job_id:string}>('/actions', { method: 'POST', body: JSON.stringify(body) });
      if (serviceAction || current === actionEpoch.current) { setMessage(operation + ' queued · ' + result.job_id.slice(0, 8)); jobsResource.reload(); activityResource.reload(); }
    } catch (cause) { if (serviceAction || current === actionEpoch.current) setActionError((cause as Error).message); }
    finally { actionPending.current = false; setBusy(false); }
  };
  const visibleNotes = useMemo(() => notes.filter(item => item.path.toLowerCase().includes(filter.toLowerCase())), [notes, filter]);
  const activeFiles = changeMode === 'daily' ? history?.files ?? [] : dream?.files ?? [];
  const delta = activeFiles.find(file => file.path === selectedDelta) ?? activeFiles[0] ?? null;
  const deltaResource = changeMode === 'daily' ? historyResource : dreamResource;
  const selectDate = (date: string) => { setChangeDate(date); setSelectedRun(''); setSelectedDelta(''); setMobilePane('list'); };
  const heading = (title: string, count: number) => <HStack gap={2} vAlign="center"><Heading level={3}>{title}</Heading><Badge label={count} variant="neutral" /></HStack>;
  const back = compact && mobilePane === 'detail' ? <Button label={view === 'changes' ? 'Back to changes' : 'Back to files'} variant="ghost" size="sm" icon={<ArrowLeftIcon />} onClick={() => { backFocus.current = true; setMobilePane('list'); }} /> : null;

  const noteList = <Layout height="fill" padding={0} header={<LayoutHeader hasDivider><Section padding={4}><VStack gap={3}>
    <HStack gap={2} vAlign="center"><Heading level={2} id="files-heading" tabIndex={-1}>Memory files</Heading><Badge label={visibleNotes.length} variant="neutral" /></HStack>
    <Toolbar label="Memory filters" size="sm" startContent={<TextInput label="Filter memory files" isLabelHidden value={filter} onChange={setFilter} placeholder="Filter memory files" hasClear size="sm" width="100%" />} />
  </VStack></Section></LayoutHeader>} content={<LayoutContent isScrollable padding={4} label="Memory file list">
    <ResourceFeedback {...notesResource} label="memory files" retry={notesResource.reload} />
    {notesResource.phase === 'success' && (visibleNotes.length ? <List density="compact" hasDividers header={<Text type="supporting">Files for {owner}</Text>}>
      {visibleNotes.map(item => <ListItem key={item.id} label={item.path} description={item.lines + ' lines · ' + item.updated_at.slice(0, 10)} isSelected={selectedPath === item.path} onClick={() => openNote(item.path)} />)}
    </List> : <VStack gap={3}><EmptyState title={filter ? 'No memory files match' : 'No memory files yet'} description={filter ? 'Clear the filter to see this agent’s archive.' : 'Curated notes will appear here when this agent saves memory.'} isCompact />{filter && <Button label="Clear filter" variant="secondary" size="sm" onClick={() => setFilter('')} />}</VStack>)}
    {!owner && <EmptyState title="Choose an agent" description="Select an available memory namespace above." isCompact />}
  </LayoutContent>} />;
  const reader = <Layout height="fill" padding={0} header={<LayoutHeader hasDivider><Section padding={4}><VStack gap={2}>{back}<HStack gap={3} vAlign="center">
    <StackItem size="fill"><VStack gap={1}><Text type="supporting" color="accent">{owner || 'Agent'} memory</Text><Heading level={2} style={{ overflowWrap: 'anywhere' }}>{selectedPath || 'Select a memory file'}</Heading></VStack></StackItem>
    <Button label="Copy memory file" variant="secondary" size="sm" icon={<DocumentDuplicateIcon />} isIconOnly={compact} isDisabled={!note || noteResource.phase !== 'success'} clickAction={async () => {
      if (!note) return;
      setActionScope('agent');
      try { await navigator.clipboard.writeText(note.content); setMessage('Memory file copied'); setActionError(''); }
      catch { setActionError('Could not copy memory file. Clipboard access is unavailable; select and copy the text instead.'); }
    }} />
  </HStack></VStack></Section></LayoutHeader>} content={<LayoutContent isScrollable padding={4} label="Memory file contents">
    <ResourceFeedback {...noteResource} label="memory file" retry={noteResource.reload} />
    {noteResource.phase === 'success' && note && <Markdown headingLevelStart={3} contentWidth="68ch" autolink="gfm">{note.content}</Markdown>}
    {noteResource.phase === 'idle' && <EmptyState title="Select a memory file" description="Choose a file from the archive to inspect its curated contents." />}
  </LayoutContent>} />;
  const changeList = <Layout height="fill" padding={0} header={<LayoutHeader hasDivider><Section padding={4}><VStack gap={3}>
    <Heading level={2} id="changes-heading" tabIndex={-1}>Change history</Heading>
    <Toolbar label="Change filters" size="sm" startContent={<VStack gap={3}>
    <DateInput label="Agent-local date" value={isoDate(changeDate || undefined)} onChange={value => selectDate(value ?? '')} min={isoDate(history?.dates.at(-1))} max={isoDate(history?.dates[0])} size="sm" />
    <SegmentedControl label="Change scope" value={changeMode} onChange={next => { setChangeMode(next); setSelectedDelta(''); setMobilePane('list'); }} layout="fill" size="sm"><SegmentedControlItem value="daily" label="Whole day" /><SegmentedControlItem value="dream" label="One dream" /></SegmentedControl>
    </VStack>} />
  </VStack></Section></LayoutHeader>} content={<LayoutContent isScrollable padding={4} label="Changed memory files"><VStack gap={4}>
    <ResourceFeedback {...historyResource} label="change history" retry={historyResource.reload} />
    {historyResource.phase === 'success' && changeMode === 'dream' && <List density="compact" hasDividers header={heading('Dreams', history?.runs.length ?? 0)}>
      {history?.runs.length ? history.runs.map(item => <ListItem key={item.run_id} label={new Date(item.completed_at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} description={item.trigger + ' · ' + item.file_count + ' files · ' + item.applied + ' applied'} isSelected={runId === item.run_id} onClick={() => { setSelectedRun(item.run_id); setSelectedDelta(''); }} />) : <EmptyState title="No dreams on this date" description="Choose another day to inspect its runs." isCompact />}
    </List>}
    {historyResource.phase === 'success' && changeMode === 'dream' && <ResourceFeedback {...dreamResource} label="dream details" retry={dreamResource.reload} />}
    {historyResource.phase === 'success' && (changeMode === 'daily' || dreamResource.phase === 'success' || !runId) && <List density="compact" hasDividers header={heading('Changed files', activeFiles.length)}>
      {activeFiles.length ? activeFiles.map(file => <ListItem key={file.path} label={file.path.replace('agents/' + owner + '/', '')} description={file.operation} isSelected={delta?.path === file.path} onClick={() => { setSelectedDelta(file.path); if (compact) setMobilePane('detail'); }} endContent={<StatusDot variant={file.operation === 'added' ? 'success' : file.operation === 'deleted' ? 'error' : 'accent'} label={file.operation} />} />) : <EmptyState title="No curated changes" description="Choose another date; this scope has no changed memory files." isCompact />}
    </List>}
    {!owner && <EmptyState title="Choose an agent" description="Select an available memory namespace above." isCompact />}
  </VStack></LayoutContent>} />;
  const changeReader = <Layout height="fill" padding={0} header={<LayoutHeader hasDivider><Section padding={4}><VStack gap={2}>{back}
    <Text type="supporting" color="accent">{owner} · {changeMode === 'daily' ? 'daily delta' : 'dream delta'}</Text>
    <Heading level={2} style={{ overflowWrap: 'anywhere' }}>{delta?.path.replace('agents/' + owner + '/', '') ?? 'Select a changed file'}</Heading>
    {delta && <Text color="secondary">{delta.operation} on {history?.date ?? changeDate}</Text>}
  </VStack></Section></LayoutHeader>} content={<LayoutContent isScrollable padding={4} label="Exact memory delta">
    <ResourceFeedback {...deltaResource} label="memory delta" retry={deltaResource.reload} />
    {deltaResource.phase === 'success' && (delta ? <DifferencePane key={owner + delta.path} delta={delta} compact={compact} /> : <EmptyState title="No delta selected" description="Choose a date, dream and file to compare exact before and after content." />)}
  </LayoutContent>} />;
  const index = status?.index?.ready ? {variant:'success' as const, label:'Search ready'} : {variant:'warning' as const, label:'Building'};
  const metrics = <Grid columns={{minWidth:180, max:4, repeat:'fit'}} gap={3}>
    <Metric label="Search index" value={status?.index?.documents == null ? 'Ready' : status.index.documents + ' documents'} state={index} />
    <Metric label="Dream scheduler" value={status?.scheduler && status.scheduler.enabled !== false ? 'Enabled' : 'Disabled'} state={health(Boolean(status?.scheduler) && status?.scheduler?.enabled !== false, status?.scheduler?.last_error)} />
    <Metric label="Curated Git history" value={status?.snapshots && status.snapshots.enabled !== false ? 'Enabled' : 'Disabled'} state={health(Boolean(status?.snapshots) && status?.snapshots?.enabled !== false, status?.snapshots?.last_error)} />
    <Metric label="Reconciliation" value={(status?.reconciliation?.diagnostics?.length ?? 0) + ' diagnostics'} state={status?.reconciliation?.last_error ? {variant:'error', label:'Failed'} : {variant:'success', label:'Clean'}} />
  </Grid>;
  const operations = <Layout height="fill" padding={0} header={<LayoutHeader hasDivider><Section padding={4}><VStack gap={3}>
    <Heading level={2}>Operations</Heading><HStack gap={3} wrap="wrap" vAlign="center">
      <Button label={'Run ' + (owner || 'agent') + ' dream'} variant="primary" icon={<MoonIcon />} isDisabled={busy || !owner || !status?.ready || status.dreaming[owner]?.enabled !== true} clickAction={() => run('dream')} />
      <Button label="Rebuild search index" tooltip="Refresh search from stored memory; does not create memory or run a dream" variant="secondary" icon={<ArrowPathIcon />} isDisabled={busy || !status?.ready} clickAction={() => run('reindex')} />
      <Button label="Save checkpoint" tooltip="Record curated memory in local Git history; not a full-system backup or a dream" variant="secondary" icon={<CircleStackIcon />} isDisabled={busy || !status?.ready} clickAction={() => run('snapshot')} />
      {busy && <Spinner label="Submitting operation" />}
    </HStack>
  </VStack></Section></LayoutHeader>} content={<LayoutContent isScrollable padding={4} label="Service operations"><VStack gap={5}>
    <ResourceFeedback {...statusResource} label="service status" retry={statusResource.reload} />
    {status && <Section padding={0} dividers={['bottom']}>{metrics}</Section>}
    <VStack gap={3}><HStack gap={3} vAlign="center"><Heading level={2}>Dream activity for {owner || 'selected agent'}</Heading><Button label="Refresh dream activity" variant="ghost" size="sm" onClick={activityResource.reload} isDisabled={!owner || activityResource.phase === 'pending'} /></HStack>
      <ResourceFeedback {...activityResource} label="dream activity" retry={activityResource.reload} />
      {activity && <DreamActivityView activity={activity} onChanges={item => { if (!item.local_date || !item.run_id) return; setView('changes'); setChangeDate(item.local_date); setChangeMode('dream'); setSelectedRun(item.run_id); setSelectedDelta(''); setMobilePane('list'); }} />}
      {!owner && <EmptyState title="Choose an agent" description="Select an agent to inspect its automatic and manual dream history." isCompact />}
    </VStack>
    <Text color="secondary">Maintenance is separate from dreaming: a checkpoint records curated memory in local Git history; an import copies previously saved Markdown into memory; reindexing rebuilds search.</Text>
    <HStack gap={3} vAlign="center"><Heading level={2}>Maintenance and requested jobs</Heading><Button label="Refresh operations" isIconOnly icon={<ArrowPathIcon />} variant="ghost" size="sm" isDisabled={jobsResource.phase === 'pending'} onClick={jobsResource.reload} /></HStack>
    <ResourceFeedback {...jobsResource} label="operations" retry={jobsResource.reload} />
    {jobsResource.phase === 'success' && (jobs.length ? <List density="compact" hasDividers header={<Text type="supporting">Shared maintenance and manual requests{owner ? ' for ' + owner : ''}; automatic dreams are listed above</Text>}>
      {jobs.map(job => <ListItem key={job.id} label={maintenanceLabel(job.operation)} description={maintenanceDescription(job)} endContent={<HStack gap={2} vAlign="center"><StatusDot variant={job.state === 'failed' ? 'error' : job.state === 'succeeded' ? 'success' : 'warning'} label={job.state} isPulsing={job.state === 'running'} /><Text type="supporting">{job.state}</Text></HStack>} />)}
    </List> : <EmptyState title="No maintenance jobs recorded" description="This ledger contains imports, checkpoints, reindexing and manual requests—not automatic dream history." isCompact />)}
    <Link href="https://agentsview.example.com" target="_blank" rel="noreferrer">Transcripts in AgentsView ↗</Link>
  </VStack></LayoutContent>} />;
  const workspace = view === 'changes' ? [changeList, changeReader] : [noteList, reader];
  const privateFailure = owner === 'carlos' && [notesResource, noteResource, historyResource, dreamResource, activityResource].some(resource => resource.phase === 'error');
  const panel = view === 'operations' ? operations : !owner || privateFailure ? <Section padding={4}><EmptyState title={privateFailure ? 'Memory access unavailable' : 'Choose an agent'} description="Select an available memory namespace above; unavailable content is not retained." /></Section> : compact ? workspace[mobilePane === 'detail' ? 1 : 0] : <Layout height="fill" padding={0} start={<LayoutPanel width={view === 'changes' ? 380 : 340} padding={0} isScrollable={false} hasDivider label={view === 'changes' ? 'Change history' : 'Memory files'}>{workspace[0]}</LayoutPanel>} content={<LayoutContent padding={0} isScrollable={false} label={view === 'changes' ? 'Change reader' : 'Memory reader'}>{workspace[1]}</LayoutContent>} />;
  const serviceReady = status?.ready ?? false;
  return <Theme theme={neutralTheme} mode="system"><AppShell height="fill" variant="section" contentPadding={0} topNav={<TopNav label="Shared Memory navigation" heading={<TopNavHeading heading="Shared Memory" superheading={compact ? undefined : 'the host'} headingHref="/ui/" logo={<CircleStackIcon />} />} endContent={<StatusDot variant={serviceReady ? 'success' : 'warning'} label={serviceReady ? 'Service ready' : 'Service unavailable'} isPulsing={statusResource.phase === 'pending'} />} />}>
    <Layout height="fill" padding={0} header={<LayoutHeader hasDivider={false}><VStack gap={0}>
      <Section padding={4}><HStack gap={4} wrap="wrap" vAlign="center"><StackItem size="fill"><VStack gap={1}>
        <Heading level={1}>Memory observatory</Heading><Text color="secondary">Curated memory and its change history.</Text>
      </VStack></StackItem><Selector label="Agent" options={availableAgents.map(name => ({value:name, label:name[0]!.toUpperCase() + name.slice(1)}))} value={owner} onChange={selectAgent} isDisabled={!status} placeholder="Choose an agent" presentation="adaptive" width={compact ? '100%' : 340} /></HStack></Section>
      {statusResource.phase !== 'success' && !status && <Section padding={3}><ResourceFeedback {...statusResource} label="service status" retry={statusResource.reload} /></Section>}
      {accessError && <Section padding={3}><Banner status="error" title="Memory access unavailable" description={accessError} endContent={<Button label="Refresh access" onClick={() => { selectAgent('carlos'); setAccessError(''); statusResource.reload(); }} />} /></Section>}
      {(actionScope === 'service' || owner && !privateFailure) && actionError && <Section padding={3}><Banner status="error" title="Action failed" description={actionError} endContent={<Button label="Dismiss action error" onClick={() => setActionError('')} />} /></Section>}
      {(actionScope === 'service' || owner && !privateFailure) && message && <Section padding={3}><Banner status="success" title={message} isDismissable onDismiss={() => setMessage('')} /></Section>}
      <TabList value={view} onChange={next => { setView(next); setMobilePane('list'); }} role="tablist" hasDivider layout="fill" size={compact ? 'sm' : 'md'}>
        <Tab id="memory-tab" value="memory" label="Memory" panelId="memory-panel" icon={<CircleStackIcon />} />
        <Tab id="changes-tab" value="changes" label="Changes" panelId="changes-panel" icon={<ClockIcon />} />
        <Tab id="operations-tab" value="operations" label="Operations" panelId="operations-panel" icon={<ArrowPathIcon />} />
      </TabList>
    </VStack></LayoutHeader>} content={<LayoutContent padding={0} isScrollable={false} id={view + '-panel'} role="tabpanel" aria-labelledby={view + '-tab'}>{panel}
      {['memory','changes','operations'].filter(name => name !== view).map(name => <Section key={name} hidden id={name + '-panel'} role="tabpanel" aria-labelledby={name + '-tab'} padding={0} />)}
    </LayoutContent>} />
  </AppShell></Theme>;
}

const root = document.getElementById('root');
if (!root) throw new Error('Dashboard root is missing');
createRoot(root).render(<StrictMode><App /></StrictMode>);
