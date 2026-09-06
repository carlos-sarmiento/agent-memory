import { mkdirSync } from 'node:fs';
import { afterEach } from 'vitest';
import { bindDreamWorkspace } from '../src/dreaming/state.js';
import { sha256 } from '../src/storage/markdown.js';
import * as events from '../src/upstream/host/events.js';
import { createMemoryCoreTestHarness } from './upstream-harness.js';
const bindings=new Map<string,()=>void>();
function bind(workspace:string){if(!bindings.has(workspace)){mkdirSync(workspace,{recursive:true});bindings.set(workspace,bindDreamWorkspace(workspace,`a${sha256(workspace).slice(0,32)}`));}}
export function resetPluginStateStoreForTests(){for(const release of bindings.values())release();bindings.clear();}
afterEach(resetPluginStateStoreForTests);
export function createPluginSdkTestHarness(){const fixture=createMemoryCoreTestHarness();return{createTempDir:fixture.createTempWorkspace};}
export const appendMemoryHostEvent:typeof events.appendMemoryHostEvent=(workspace,event,options)=>{bind(workspace);return events.appendMemoryHostEvent(workspace,event,options);};
export const readMemoryHostEvents:typeof events.readMemoryHostEvents=params=>{bind(params.workspaceDir);return events.readMemoryHostEvents(params);};
export const readMemoryHostEventRecords:typeof events.readMemoryHostEventRecords=params=>{bind(params.workspaceDir);return events.readMemoryHostEventRecords(params);};
export const listStoredMemoryHostEvents:typeof events.listStoredMemoryHostEvents=params=>{bind(params.workspaceDir);return events.listStoredMemoryHostEvents(params);};
export {normalizeMemoryHostEventRecordForStorage,setMaxMemoryHostEventsForTests} from '../src/upstream/host/events.js';
