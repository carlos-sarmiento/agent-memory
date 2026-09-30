import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { Theme } from '@astryxdesign/core/theme';
import { AppShell } from '@astryxdesign/core/AppShell';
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
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { ArrowLeftIcon, ArrowPathIcon, CircleStackIcon, ClockIcon, DocumentDuplicateIcon, MoonIcon } from '@heroicons/react/24/outline';

interface NoteSummary { path: string; id: string; tags: string[]; updated_at: string; lines: number }
interface NoteDetail { agent_id: string; path: string; content: string; revision: string; tags: string[] }
interface Job { id: string; operation: string; state: 'queued'|'running'|'succeeded'|'failed'; created_at: string; error?: string; result?: { reason?: string } }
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
  return { variant: 'success' as const, label: 'Operational' };
}
const isoDate = (value: string|undefined) => value as ISODateString|undefined;

function Metric({ label, value, state }: { label: string; value: string; state: { variant: 'success'|'warning'|'error'|'neutral'|'accent'; label: string } }) {
  return <Card padding={4} minHeight={112}>
    <VStack gap={4}>
      <HStack gap={2} vAlign="center"><StatusDot variant={state.variant} label={state.label} /><Text type="supporting">{label}</Text></HStack>
      <Heading level={2}>{value}</Heading>
      <Text type="supporting" color="secondary">{state.label}</Text>
    </VStack>
  </Card>;
}

function App() {
  const [status, setStatus] = useState<ServiceStatus|null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [agent, setAgent] = useState('');
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [note, setNote] = useState<NoteDetail|null>(null);
  const [filter, setFilter] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [view, setView] = useState('memory');
  const [changeMode, setChangeMode] = useState('daily');
  const [history, setHistory] = useState<ChangeHistory|null>(null);
  const [changeDate, setChangeDate] = useState('');
  const [dream, setDream] = useState<DreamRun|null>(null);
  const [delta, setDelta] = useState<FileDelta|null>(null);
  const [mobilePane, setMobilePane] = useState<'list'|'detail'>('list');
  const [showStatus, setShowStatus] = useState(false);
  const [showOperations, setShowOperations] = useState(false);
  // The fixed desktop panels need room for 330 + content + 360; below this, reveal one pane at a time.
  const compact = useMediaQuery('(max-width: 76em)');
  const compactRef = useRef(compact);
  compactRef.current = compact;
  const previousCompact = useRef(compact);
  const explicitlySelectedNote = useRef(false);
  const selectedAgent = useRef('');
  const epoch = useRef(0);
  const requests = useRef(new AbortController());
  const statusRequest = useRef(0);
  const noteRequest = useRef(0);
  const invalidateView = () => {
    epoch.current++; noteRequest.current++; explicitlySelectedNote.current = false; requests.current.abort(); requests.current = new AbortController();
    setNotes([]); setNote(null); setHistory(null); setDream(null); setDelta(null);
    setChangeDate(''); setFilter(''); setJobs([]); setMessage(''); setMobilePane('list'); setShowOperations(false);
  };
  const selectAgent = (next: string) => {
    if (selectedAgent.current === next) return;
    invalidateView(); selectedAgent.current = next; setAgent(next);
  };
  const denied = (cause: unknown, owner: string) => {
    if ((cause as Error).name === 'AbortError') return;
    if (owner === 'carlos' && selectedAgent.current === owner) {
      invalidateView(); selectedAgent.current = ''; setAgent(''); setStatus(null);
    }
    setError((cause as Error).message);
  };
  const refreshStatus = async () => {
    const request = ++statusRequest.current;
    try {
      const next = await api<ServiceStatus>('/status');
      if (request !== statusRequest.current) return;
      if (!next.agents.includes(selectedAgent.current)) selectAgent(next.agents[0] || '');
      setStatus(next); setError('');
    } catch (cause) {
      if (request !== statusRequest.current) return;
      if (selectedAgent.current === 'carlos') selectAgent('');
      setStatus(null); setError((cause as Error).message);
    }
  };
  const refreshJobs = async () => {
    const current = epoch.current; const target = selectedAgent.current;
    if (!target) return;
    try { const result = await api<{jobs: Job[]}>(`/jobs?agent=${encodeURIComponent(target)}`, { signal: requests.current.signal }); if (current === epoch.current && selectedAgent.current === target) setJobs(result.jobs); }
    catch (cause) { if (current === epoch.current && (cause as Error).name !== 'AbortError') setError((cause as Error).message); }
  };
  useEffect(() => { void refreshStatus(); void refreshJobs(); const timer = window.setInterval(() => { void refreshStatus(); void refreshJobs(); }, 15000); return () => { window.clearInterval(timer); requests.current.abort(); }; }, []);
  useEffect(() => {
    if (!agent) return;
    const current = epoch.current; let active = true;
    noteRequest.current++; setNotes([]); setNote(null); setFilter(''); setMobilePane('list');
    void refreshJobs();
    void api<{notes: NoteSummary[]}>(`/agents/${encodeURIComponent(agent)}/notes`, { signal: requests.current.signal }).then(value => {
      if (!active || current !== epoch.current || selectedAgent.current !== agent) return;
      setNotes(value.notes);
    }).catch(cause => { if (active && current === epoch.current) denied(cause, agent); });
    return () => { active = false; };
  }, [agent]);
  useEffect(() => {
    // Resizing changes presentation, not the selected file or the agent's archive.
    if (!previousCompact.current && compact && note) setMobilePane('detail');
    previousCompact.current = compact;
  }, [compact, note]);
  useEffect(() => {
    if (view === 'memory' && !compact && !note && notes[0] && !explicitlySelectedNote.current) void openNote(agent, notes[0].path, epoch.current, false);
  }, [compact, agent, notes, note, view]);
  useEffect(() => {
    if (!agent || view !== 'changes') return;
    const current = epoch.current; let active = true;
    const selectedDate = changeDate ? `/${changeDate}` : '';
    void api<ChangeHistory>(`/agents/${encodeURIComponent(agent)}/changes${selectedDate}`, { signal: requests.current.signal }).then(value => {
      if (!active || current !== epoch.current || selectedAgent.current !== agent) return;
      setHistory(value); if (!changeDate && value.date) setChangeDate(value.date); setDream(null); setDelta(value.files[0] ?? null);
    }).catch(cause => { if (active && current === epoch.current) denied(cause, agent); });
    return () => { active = false; };
  }, [agent, changeDate, view]);
  useEffect(() => {
    const run = history?.runs[0]; if (changeMode !== 'dream' || !run) { setDream(null); if (changeMode === 'daily') setDelta(history?.files[0] ?? null); return; }
    const current = epoch.current; let active = true;
    void api<DreamRun>(`/agents/${encodeURIComponent(agent)}/dreams/${run.run_id}`, { signal: requests.current.signal }).then(value => {
      if (active && current === epoch.current && selectedAgent.current === agent) { setDream(value); setDelta(value.files?.[0] ?? null); }
    }).catch(cause => { if (active && current === epoch.current) denied(cause, agent); });
    return () => { active = false; };
  }, [agent, changeMode, history]);
  const openNote = async (owner: string, path: string, current = epoch.current, reveal = true) => {
    if (reveal) explicitlySelectedNote.current = true;
    const request = ++noteRequest.current;
    try {
      const value = await api<NoteDetail>(`/agents/${encodeURIComponent(owner)}/notes/${encodePath(path)}`, { signal: requests.current.signal });
      if (request !== noteRequest.current || current !== epoch.current || selectedAgent.current !== owner) return;
      setNote(value); if (reveal && compactRef.current) setMobilePane('detail'); setError('');
    } catch (cause) { if (request === noteRequest.current && current === epoch.current) denied(cause, owner); }
  };
  const run = async (operation: 'dream'|'reindex'|'snapshot') => {
    const body: Record<string,string> = { operation }; if (operation === 'dream') body.agent = agent;
    try { const result = await api<{job_id:string}>('/actions', { method: 'POST', body: JSON.stringify(body) }); setMessage(`${operation} queued · ${result.job_id.slice(0, 8)}`); setError(''); await refreshJobs(); }
    catch (cause) { setError((cause as Error).message); }
  };
  const visibleNotes = useMemo(() => notes.filter(item => item.path.toLowerCase().includes(filter.toLowerCase())), [notes, filter]);
  const index = status?.index?.ready ? { variant: 'success' as const, label: 'Search ready' } : { variant: 'warning' as const, label: 'Building' };
  const scheduler = health(status?.scheduler?.enabled, status?.scheduler?.last_error);
  const snapshots = health(status?.snapshots?.enabled, status?.snapshots?.last_error);
  const reconciliation = status?.reconciliation?.last_error ? { variant: 'error' as const, label: 'Failed' } : { variant: 'success' as const, label: 'Clean' };
  const actionButtons = <>
    <Button label={compact ? 'Dream' : `Run ${agent || 'agent'} dream`} variant="primary" icon={<MoonIcon />} isDisabled={!agent || status?.dreaming[agent]?.enabled !== true || !status?.ready} clickAction={() => run('dream')} />
    <Button label="Reindex" variant="secondary" icon={<ArrowPathIcon />} isDisabled={!status?.ready} clickAction={() => run('reindex')} />
    <Button label="Snapshot" variant="secondary" icon={<CircleStackIcon />} isDisabled={!status?.ready} clickAction={() => run('snapshot')} />
  </>;
  const actions = compact ? <VStack gap={2}>{actionButtons}</VStack> : <HStack gap={4} vAlign="center">{actionButtons}</HStack>;
  const introduction = <VStack gap={1}>
    <Heading level={1}>Memory observatory</Heading>
    <Text color="secondary">Curated knowledge and operations for agents. Conversation transcripts remain in AgentsView.</Text>
  </VStack>;

  const noteList = <VStack gap={3} height="100%">
    <TextInput label="Filter memory files" isLabelHidden value={filter} onChange={setFilter} placeholder="Filter memory files" hasClear size="sm" width="100%" />
    <HStack gap={2} vAlign="center"><Heading level={3}>Memory files</Heading><Badge label={visibleNotes.length} variant="neutral" /></HStack>
    <StackItem size="fill">
      {visibleNotes.length ? <List density="compact" hasDividers header={<Text type="supporting">Files for {agent}</Text>}>
        {visibleNotes.map(item => <ListItem key={item.id} label={item.path} description={`${item.lines} lines · ${item.updated_at.slice(0, 10)}`} isSelected={note?.path === item.path} onClick={() => void openNote(agent, item.path)} />)}
      </List> : <EmptyState title="No memory files match" description="Clear the filter to see this agent's archive." isCompact />}
    </StackItem>
  </VStack>;
  const reader = <VStack gap={4} height="100%">
    <HStack gap={3} vAlign="center">
      <StackItem size="fill"><VStack gap={1}><Text type="supporting" color="accent">{agent || 'Agent'} memory</Text><Heading level={2} style={{ overflowWrap: 'anywhere' }}>{note?.path ?? 'Select a memory file'}</Heading></VStack></StackItem>
      <Button label="Copy memory file" variant="secondary" size="sm" icon={<DocumentDuplicateIcon />} isIconOnly={compact} isDisabled={!note} clickAction={async () => { if (note) { await navigator.clipboard.writeText(note.content); setMessage('Memory file copied'); } }} />
    </HStack>
    {note ? <Markdown headingLevelStart={3} contentWidth="68ch" autolink="gfm">{note.content}</Markdown> : <EmptyState title="Select a memory file" description="Choose a file from the archive to inspect its curated contents." />}
  </VStack>;
  const jobList = <VStack gap={3} height="100%">
    <HStack gap={2} vAlign="center"><StackItem size="fill"><Heading level={3}>Recent operations</Heading></StackItem><Button label="Refresh operations" isIconOnly icon={<ArrowPathIcon />} variant="ghost" size="sm" onClick={() => void refreshJobs()} /></HStack>
    {jobs.length ? <List density="compact" hasDividers header={<Text type="supporting">Latest background jobs</Text>}>
      {jobs.map(job => <ListItem key={job.id} label={job.operation} description={job.error ?? job.result?.reason ?? new Date(job.created_at).toLocaleString()} endContent={<HStack gap={2} vAlign="center"><StatusDot variant={job.state === 'failed' ? 'error' : job.state === 'succeeded' ? 'success' : 'warning'} label={job.state} isPulsing={job.state === 'running'} /><Text type="supporting">{job.state}</Text></HStack>} />)}
    </List> : <EmptyState title="No operations yet" description="Dream, reindex, and snapshot jobs will appear here." isCompact />}
  </VStack>;
  const openDream = async (run: DreamRun) => {
    const current = epoch.current; const owner = agent;
    try {
      const value = await api<DreamRun>(`/agents/${encodeURIComponent(owner)}/dreams/${run.run_id}`, { signal: requests.current.signal });
      if (current !== epoch.current || selectedAgent.current !== owner) return;
      setDream(value); setDelta(value.files?.[0] ?? null); setError('');
    } catch (cause) { if (current === epoch.current) denied(cause, owner); }
  };
  const activeFiles = changeMode === 'daily' ? history?.files ?? [] : dream?.files ?? [];
  const changeList = <VStack gap={4} height="100%">
    <DateInput label="Agent-local date" value={isoDate(changeDate || undefined)} onChange={value => setChangeDate(value ?? '')} min={isoDate(history?.dates.at(-1))} max={isoDate(history?.dates[0])} size="sm" />
    <SegmentedControl label="Change scope" value={changeMode} onChange={setChangeMode} layout="fill" size="sm"><SegmentedControlItem value="daily" label="Whole day" /><SegmentedControlItem value="dream" label="One dream" /></SegmentedControl>
    {changeMode === 'dream' && <VStack gap={2}><HStack gap={2} vAlign="center"><Heading level={3}>Dreams</Heading><Badge label={history?.runs.length ?? 0} variant="neutral" /></HStack>
      {history?.runs.length ? <List density="compact" hasDividers>{history.runs.map(run => <ListItem key={run.run_id} label={new Date(run.completed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} description={`${run.trigger} · ${run.file_count} files · ${run.applied} applied`} isSelected={dream?.run_id === run.run_id} onClick={() => void openDream(run)} />)}</List> : <EmptyState title="No dreams on this date" description="Choose another day to inspect its runs." isCompact />}
    </VStack>}
    <VStack gap={2}><HStack gap={2} vAlign="center"><Heading level={3}>Changed files</Heading><Badge label={activeFiles.length} variant="neutral" /></HStack>
      {activeFiles.length ? <List density="compact" hasDividers>{activeFiles.map(file => <ListItem key={file.path} label={file.path.replace(`agents/${agent}/`, '')} description={file.operation} isSelected={delta?.path === file.path} onClick={() => { setDelta(file); if (compact) setMobilePane('detail'); }} endContent={<StatusDot variant={file.operation === 'added' ? 'success' : file.operation === 'deleted' ? 'error' : 'accent'} label={file.operation} />} />)}</List> : <EmptyState title="No curated changes" description="The dream completed without changing curated memory." isCompact />}
    </VStack>
  </VStack>;
  const changeReader = <VStack gap={5} height="100%">
    <VStack gap={1}><Text type="supporting" color="accent">{changeMode === 'daily' ? `${agent} · daily delta` : `${agent} · dream delta`}</Text><Heading level={2} style={{ overflowWrap: 'anywhere' }}>{delta?.path.replace(`agents/${agent}/`, '') ?? 'Select a changed file'}</Heading>{delta && <HStack gap={2} vAlign="center"><StatusDot variant={delta.operation === 'added' ? 'success' : delta.operation === 'deleted' ? 'error' : 'accent'} label={delta.operation} /><Text color="secondary">{delta.operation} on {changeDate}</Text></HStack>}</VStack>
    {delta ? <Grid columns={compact ? 1 : { minWidth: 320, max: 2, repeat: 'fit' }} gap={4}>
      <VStack gap={2}><Heading level={3}>Before</Heading><CodeBlock code={delta.before ?? '∅'} language="markdown" title="Earlier curated memory" width="100%" maxHeight="60vh" isWrapped container="section" /></VStack>
      <VStack gap={2}><Heading level={3}>After</Heading><CodeBlock code={delta.after ?? '∅'} language="markdown" title="Later curated memory" width="100%" maxHeight="60vh" isWrapped container="section" /></VStack>
    </Grid> : <EmptyState title="No delta selected" description="Choose a dream and file to compare exact before and after content." />}
  </VStack>;

  const metrics = <Grid columns={{ minWidth: 180, max: 4, repeat: 'fit' }} gap={3}><Metric label="Search index" value={status?.index?.documents == null ? (status?.index?.ready ? 'Ready' : 'Loading') : `${status.index.documents} documents`} state={index} /><Metric label="Dream scheduler" value={status?.scheduler?.enabled === false ? 'Disabled' : 'Active'} state={scheduler} /><Metric label="Curated Git history" value={status?.snapshots?.enabled === false ? 'Disabled' : 'Active'} state={snapshots} /><Metric label="Reconciliation" value={`${status?.reconciliation?.diagnostics?.length ?? 0} diagnostics`} state={reconciliation} /></Grid>;
  const serviceReady = status?.ready ?? false;
  return <Theme theme={neutralTheme} mode="system">
    <AppShell height={compact ? 'auto' : 'fill'} variant="section" contentPadding={0} topNav={<TopNav label="Shared Memory navigation" heading={<TopNavHeading heading="Shared Memory" superheading={compact ? undefined : 'the host'} headingHref="/ui/" logo={<CircleStackIcon />} />} endContent={compact ? <StatusDot variant={serviceReady ? 'success' : 'error'} label={serviceReady ? 'Service ready' : 'Service unavailable'} isPulsing={!serviceReady} /> : <HStack gap={3} vAlign="center"><StatusDot variant={serviceReady ? 'success' : 'error'} label={serviceReady ? 'Service ready' : 'Service unavailable'} isPulsing={!serviceReady} /><Text type="supporting">{serviceReady ? 'All systems ready' : 'Connecting'}</Text><Link href="https://agentsview.example.com" target="_blank" rel="noreferrer">Transcripts in AgentsView ↗</Link></HStack>} />}>
      <Layout height={compact ? 'auto' : 'fill'} padding={0} defaultHasDividers header={compact ? (error || message ? <LayoutHeader><Section padding={3}>{error ? <Text color="accent">{error}</Text> : <Text color="secondary">{message}</Text>}</Section></LayoutHeader> : undefined) : <LayoutHeader><Section padding={4}><VStack gap={4}><HStack gap={4} vAlign="center"><StackItem size="fill">{introduction}</StackItem>{actions}</HStack>{error ? <Text color="accent">{error}</Text> : message ? <Text color="secondary">{message}</Text> : null}</VStack></Section></LayoutHeader>} content={<LayoutContent padding={0}>
        <VStack gap={0} height={compact ? undefined : '100%'}>
          {!compact && <Section padding={4} dividers={['bottom']}>{metrics}</Section>}
          <Section padding={0} dividers={['bottom']}><TabList value={view} onChange={next => { noteRequest.current++; setView(next); setMobilePane('list'); }} role="tablist" hasDivider layout="fill" size={compact ? 'sm' : 'md'}><Tab value="memory" label={compact ? 'Memory' : 'Curated memory'} panelId="memory-panel" icon={<CircleStackIcon />} /><Tab value="changes" label={compact ? 'Changes' : 'Dream changes'} panelId="changes-panel" icon={<ClockIcon />} /></TabList></Section>
          {compact ? <Section padding={3} dividers={['bottom']}><VStack gap={3}>
            <Selector label="Agent" options={(status?.agents ?? []).map(name => ({ value: name, label: name[0]!.toUpperCase() + name.slice(1) }))} value={agent} onChange={selectAgent} placeholder="Choose an agent" presentation="adaptive" width="100%" />
            <HStack gap={2} vAlign="center"><Button label={showStatus ? 'Hide status' : 'Service status'} variant="secondary" size="sm" clickAction={() => setShowStatus(!showStatus)} /><Button label={showOperations ? 'Hide operations' : 'Operations'} variant="secondary" size="sm" clickAction={() => setShowOperations(!showOperations)} /></HStack>
          </VStack></Section> : <Section padding={0} dividers={['bottom']}><TabList value={agent} onChange={selectAgent} role="tablist" hasDivider layout="fill" size="md">{(status?.agents ?? []).map(name => <Tab key={name} value={name} label={name[0]!.toUpperCase() + name.slice(1)} panelId={view === 'memory' ? 'memory-panel' : 'changes-panel'} endContent={<StatusDot variant={status?.dreaming[name]?.running ? 'accent' : 'success'} label={status?.dreaming[name]?.running ? 'Dreaming' : 'Ready'} isPulsing={status?.dreaming[name]?.running} />} />)}</TabList></Section>}
          {compact && showStatus && <Section padding={3} dividers={['bottom']}>{metrics}</Section>}
          {compact && showOperations && <Section padding={3} dividers={['bottom']}><VStack gap={4}>{actions}{jobList}<Link href="https://agentsview.example.com" target="_blank" rel="noreferrer">Transcripts in AgentsView ↗</Link></VStack></Section>}
          <StackItem size="fill">{compact ? <Layout height="auto" content={<LayoutContent padding={4} label={view === 'changes' ? 'Dream changes' : 'Memory archive'}>
            {mobilePane === 'detail' ? <VStack gap={4}><Button label={view === 'changes' ? 'Back to changes' : 'Back to files'} variant="ghost" size="sm" icon={<ArrowLeftIcon />} clickAction={() => setMobilePane('list')} />{view === 'changes' ? changeReader : reader}</VStack> : view === 'changes' ? changeList : noteList}
          </LayoutContent>} /> : view === 'changes' ? <Layout height="fill" start={<LayoutPanel width={380} hasDivider padding={4} label="Change history">{changeList}</LayoutPanel>} content={<LayoutContent padding={6} label="Exact memory delta" role="tabpanel">{changeReader}</LayoutContent>} /> : <Layout height="fill" start={<LayoutPanel width={330} hasDivider padding={4} label="Memory files">{noteList}</LayoutPanel>} content={<LayoutContent padding={6} label="Memory file" role="tabpanel">{reader}</LayoutContent>} end={<LayoutPanel width={360} hasDivider padding={4} label="Recent operations">{jobList}</LayoutPanel>} />}</StackItem>
        </VStack>
      </LayoutContent>} />
    </AppShell>
  </Theme>;
}

const root = document.getElementById('root');
if (!root) throw new Error('Dashboard root is missing');
createRoot(root).render(<StrictMode><App /></StrictMode>);
