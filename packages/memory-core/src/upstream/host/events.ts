import { normalizeMemoryHostEventRecordForStorage } from './event-normalization.js';
export { normalizeMemoryHostEventRecordForStorage } from './event-normalization.js';
import { randomUUID } from 'node:crypto';
import { safePath } from '../../storage/paths.js';
import { atomicWrite } from '../../storage/atomic.js';
import { encodeRecord } from '../../storage/markdown.js';
import { normalizeMemoryCoreWorkspaceKey } from '../../dreaming/state.js';
export async function appendMemoryHostEvent(workspace:string,event:unknown){
 const normalized=normalizeMemoryHostEventRecordForStorage(event);if(!normalized)throw new TypeError('Memory host event is invalid');
 const agent=normalizeMemoryCoreWorkspaceKey(workspace);const key=randomUUID();
 await atomicWrite(await safePath(workspace,`.state/events/${key}.md`,true),encodeRecord(agent,'memory-host.events',key,normalized));
}
