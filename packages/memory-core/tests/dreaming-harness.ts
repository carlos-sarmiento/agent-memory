import { afterEach } from 'vitest';
import { createMemoryCoreTestHarness as filesystemHarness } from './upstream-harness.js';
import { bindDreamWorkspace } from '../src/dreaming/state.js';
import { writeMemoryCoreWorkspaceEntries, writeMemoryCoreWorkspaceEntry } from '../src/dreaming/state.js';
export function createMemoryCoreTestHarness(){
 const filesystem=filesystemHarness();const releases:Array<()=>void>=[];afterEach(()=>{for(const release of releases.splice(0))release();});
 return {async createTempWorkspace(prefix:string){const workspace=await filesystem.createTempWorkspace(prefix);releases.push(bindDreamWorkspace(workspace,'main'));return workspace;}};
}
async function raw(workspaceDir:string,kind:'recall'|'phase',store:{updatedAt:string;entries:Record<string,unknown>}){
 await writeMemoryCoreWorkspaceEntries({workspaceDir,namespace:kind==='recall'?'short-term-recall':'short-term-phase-signals',entries:Object.entries(store.entries).map(([key,value])=>({key,value}))});
 await writeMemoryCoreWorkspaceEntry({workspaceDir,namespace:'short-term-meta',key:kind,value:{updatedAt:store.updatedAt}});
}
import { readStore, readPhaseSignalStore } from '../src/upstream/short-term-promotion-store.js';
export const shortTermTestState={readRecallStore:readStore,readPhaseSignalStore,SHORT_TERM_RECALL_MAX_ENTRIES:512,SHORT_TERM_RECALL_MAX_SNIPPET_CHARS:800,
async writeShortTermLock(workspaceDir:string,entry:ShortTermLockEntry){await openMemoryCoreStateStore<ShortTermLockEntry>({namespace:'short-term-locks',maxEntries:4096}).register(memoryCoreWorkspaceStateKey(workspaceDir),entry);},
async deleteShortTermLock(workspaceDir:string){await openMemoryCoreStateStore({namespace:'short-term-locks',maxEntries:4096}).delete(memoryCoreWorkspaceStateKey(workspaceDir));},writeRawRecallStore:(workspaceDir:string,store:Parameters<typeof raw>[2])=>raw(workspaceDir,'recall',store),writeRawPhaseSignalStore:(workspaceDir:string,store:Parameters<typeof raw>[2])=>raw(workspaceDir,'phase',store)};
import { consolidateMemory } from '../src/upstream/dreaming-consolidation.js';
export function consolidateMemoryForTests(params:Omit<Parameters<typeof consolidateMemory>[0],'agentId'>){return consolidateMemory({...params,agentId:'memory-core-test'});}

import { applyShortTermPromotions } from '../src/upstream/short-term-promotion-apply.js';
export function applyShortTermPromotionsForTests(params:Omit<Parameters<typeof applyShortTermPromotions>[0],'agentId'>){return applyShortTermPromotions({...params,agentId:'main'});}

import { openMemoryCoreStateStore, memoryCoreWorkspaceStateKey } from '../src/dreaming/state.js';
import type { ShortTermLockEntry } from '../src/upstream/short-term-promotion-types.js';

import { readMemoryCoreWorkspaceEntries, DREAMING_DAILY_INGESTION_NAMESPACE } from '../src/upstream/dreaming-state.js';
import { normalizeDailyIngestionState } from '../src/upstream/dreaming-ingestion-state.js';
import { readSessionIngestionState } from '../src/upstream/session-ingestion.js';
export const dreamingTestState={readSessionIngestionState,async readDailyIngestionState(workspaceDir:string){
 const entries=await readMemoryCoreWorkspaceEntries({workspaceDir,namespace:DREAMING_DAILY_INGESTION_NAMESPACE});
 return normalizeDailyIngestionState({version:1,files:Object.fromEntries(entries.map(entry=>[entry.key,entry.value]))});
}};
