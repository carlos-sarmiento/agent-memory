// Original transcript fixtures enter the real canonical session renderer. Only
// OpenClaw discovery metadata, absent from the agent runtime wire contract, is substituted.
import { afterEach, beforeEach, vi } from 'vitest';
import * as engine from '../src/upstream/host/engine-sessions.js';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withDreamSessionCorpus, type CanonicalSession } from '../src/dreaming/session-source.js';
import { runDreamingSweepPhases as run } from '../src/upstream/dreaming-phases.js';
export { filterRecallEntriesWithinLookback, previewRemDreaming, seedHistoricalDailyMemorySignals } from '../src/upstream/dreaming-phases.js';
const entries = new Map<string, {session:CanonicalSession; entry:any; sessionKey:string}>();
// Vitest moves on from a timed-out test while its body keeps running. Each test gets a token;
// bindDreamingTest() attaches it to the test's async chain, so a late call from an older test's
// chain is recognized: its cleanup becomes a no-op and its access to shared state is refused.
const dreamingTest = new AsyncLocalStorage<object>();
let activeDreamingTest: object = {};
/** Call from synchronous test code after its first await (never in the runner's own context). */
export function bindDreamingTest() { dreamingTest.enterWith(activeDreamingTest); }
export function isStaleDreamingTest() { const bound = dreamingTest.getStore(); return bound !== undefined && bound !== activeDreamingTest; }
export function assertCurrentDreamingTest() { if (isStaleDreamingTest()) throw new Error('Refused a late call from a timed-out dreaming test'); }
beforeEach(()=>{activeDreamingTest={};vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date("2026-04-05T10:00:00Z"));
 vi.spyOn(engine,'loadMemorySessionMetadata').mockImplementation(params=>({hookExternalContentSource:entries.get(params.agentId+':'+params.sessionId)?.entry.hookExternalContentSource??null,channel:null,chatType:null}));});
afterEach(()=>{entries.clear();vi.mocked(engine.loadMemorySessionMetadata).mockRestore();vi.useRealTimers();});
export function clearRuntimeConfigSnapshot() {}
export function resolveSessionTranscriptsDirForAgent(agent:string){assertCurrentDreamingTest();return join(process.env.OPENCLAW_STATE_DIR!, 'agents', agent, 'sessions');}
export async function upsertSessionEntry(params:any){
 assertCurrentDreamingTest();
 const key=params.agentId+':'+params.entry.sessionId;
 const prior=entries.get(key);
 entries.set(key,{session:prior?.session??{sessionId:params.entry.sessionId,acknowledgedSeq:-1,events:[]},entry:params.entry,sessionKey:params.sessionKey});
}
export async function appendSessionTranscriptMessageByIdentity(params:any){
 assertCurrentDreamingTest();
 const record=entries.get(params.agentId+':'+params.sessionId)!;
 const m=params.message; const seq=++record.session.acknowledgedSeq;
 const digest=createHash('sha256').update(JSON.stringify(m)).digest('hex');
 const text=typeof m.content==='string'?m.content:Array.isArray(m.content)?m.content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n'):'';
 const kind=record.entry.spawnedBy||record.sessionKey.includes(':subagent:')?'subagent':record.sessionKey.includes(':cron:')?'cron':record.sessionKey.includes(':dreaming-narrative-')?'unknown':'interactive';
 if(!text||m.provenance?.sourceTool==='heartbeat'||(m.role==='user'&&(/^(System(?: \(untrusted\))?: \[|\[cron:|Read HEARTBEAT\.md)/.test(text)))||(m.role==='assistant'&&text==='HEARTBEAT_OK')){record.session.events.push({seq,source_digest:digest,skipped_reason:'non_text'});return;}
 record.session.events.push({seq,time:new Date(m.timestamp).toISOString(),role:m.role,text,source_digest:digest,source_message_id:null,author_id:null,origin_class:m.provenance?.kind==='internal_system'?'system':m.__openclaw?.senderIsOwner?'owner':m.role==='assistant'?'agent':'untrusted',session_kind:kind});
}
export async function runDreamingSweepPhases(params:Parameters<typeof run>[0]){
 assertCurrentDreamingTest();
 const sessions=[...entries].filter(([key])=>key.startsWith(params.agentId+':')).map(([,record])=>record.session);
 return withDreamSessionCorpus(params.workspaceDir,sessions,()=>run(params));
}
