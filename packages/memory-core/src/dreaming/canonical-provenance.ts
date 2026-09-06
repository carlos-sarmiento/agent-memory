import { randomUUID } from 'node:crypto';
import { MemoryError } from '../errors.js';
import { decodeRecord,encodeRecord,sha256,type Provenance } from '../storage/markdown.js';
import type { Snapshot } from '../storage/store.js';
import { deriveStoredArtifactProvenance,normalizeMemoryArtifactRelativePath,normalizeStoredProvenance } from '../upstream/host/memory-artifact-provenance.js';

/** Uses the same extracted upstream transition inside the canonical transaction. */
export function canonicalArtifactProvenanceChange(params:{agent:string;path:string;before:string;after:string;provenance:Provenance;snapshot:Snapshot}):[string,string]|undefined{
 const relativePath=normalizeMemoryArtifactRelativePath(params.path);if(!relativePath)return;
 const workspaceKey=sha256(params.agent);const key=`${workspaceKey}:${sha256(relativePath)}`;
 const path=`agents/${params.agent}/.state/records/memory-artifact-provenance/${sha256(key)}.md`;
 const bytes=params.snapshot.get(path);let previous:Parameters<typeof deriveStoredArtifactProvenance>[0];
 if(bytes!==undefined){const record=decodeRecord(bytes);if(record.agent!==params.agent||record.namespace!=='memory-artifact-provenance'||record.key!==key)throw new MemoryError('storage','Artifact quarantine identity mismatch');previous=record.value as typeof previous;}
 const result=deriveStoredArtifactProvenance(previous,{workspaceKey,relativePath,storeKey:key},{workspaceDir:params.agent,relativePath,contentBefore:params.before,contentAfter:params.after,originClass:params.provenance.originClass==='owner'||params.provenance.originClass==='agent'?'agent':'untrusted',observedAt:params.provenance.observedAt},randomUUID());
 if(bytes!==undefined&&!result.previous)throw new MemoryError('storage','Invalid artifact quarantine record');
 return[path,encodeRecord(params.agent,'memory-artifact-provenance',key,result.next)];
}

/** Metadata alone cannot authenticate bytes edited outside the writer. */
export function effectiveArtifactProvenance(params:{agent:string;path:string;parserView:string;provenance:Provenance;snapshot:Snapshot}):Provenance{
 const relativePath=normalizeMemoryArtifactRelativePath(params.path);if(!relativePath)return params.provenance;
 const workspaceKey=sha256(params.agent);const storeKey=`${workspaceKey}:${sha256(relativePath)}`;
 const bytes=params.snapshot.get(`agents/${params.agent}/.state/records/memory-artifact-provenance/${sha256(storeKey)}.md`);
 if(bytes===undefined)return{...params.provenance,originClass:'untrusted'};
 const record=decodeRecord(bytes);
 if(record.agent!==params.agent||record.namespace!=='memory-artifact-provenance'||record.key!==storeKey)throw new MemoryError('storage','Artifact quarantine identity mismatch');
 const stored=normalizeStoredProvenance(record.value as Parameters<typeof normalizeStoredProvenance>[0],{workspaceKey,relativePath,storeKey});
 if(!stored)throw new MemoryError('storage','Invalid artifact quarantine record');
 return stored.originClass==='untrusted'||stored.fileHash!==sha256(params.parserView)?{...params.provenance,originClass:'untrusted'}:params.provenance;
}

/** Preserve upstream clear-if-current semantics when an ordinary note is deleted. */
export function canonicalArtifactProvenanceDeletion(params:{agent:string;path:string;before:string;snapshot:Snapshot}):[string,null]|undefined{
 const relativePath=normalizeMemoryArtifactRelativePath(params.path);if(!relativePath)return;
 const workspaceKey=sha256(params.agent);const storeKey=`${workspaceKey}:${sha256(relativePath)}`;const path=`agents/${params.agent}/.state/records/memory-artifact-provenance/${sha256(storeKey)}.md`;
 const bytes=params.snapshot.get(path);if(bytes===undefined)return;
 const record=decodeRecord(bytes);if(record.agent!==params.agent||record.namespace!=='memory-artifact-provenance'||record.key!==storeKey)throw new MemoryError('storage','Artifact quarantine identity mismatch');
 const stored=normalizeStoredProvenance(record.value as Parameters<typeof normalizeStoredProvenance>[0],{workspaceKey,relativePath,storeKey});if(!stored)throw new MemoryError('storage','Invalid artifact quarantine record');
 return stored.fileHash===sha256(params.before)?[path,null]:undefined;
}
