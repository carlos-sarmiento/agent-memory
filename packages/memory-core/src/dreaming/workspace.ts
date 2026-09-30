import { mkdtemp,mkdir,writeFile,readFile,readdir,rm,lstat,realpath } from 'node:fs/promises';
import { join,resolve,relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryError } from '../errors.js';
import { MarkdownStore,type Snapshot } from '../storage/store.js';
import { NoteRepository,artifactEntries,isDailyNotePath,journalArtifactPayload,type NoteDocument,type NoteMetadata,type EntryMetadata } from '../storage/notes.js';
import { parseMarkdown,renderMarkdown,encodeRecord,decodeRecord,sha256,compareCodePoints,agentIdSchema,type Provenance } from '../storage/markdown.js';
import { safePath } from '../storage/paths.js';
import { bindDreamWorkspace } from './state.js';
import { recordMemoryArtifactWriteProvenance } from '../upstream/host/memory-artifact-provenance.js';
import { readShortTermRecallEntries } from '../upstream/short-term-promotion-record.js';
import { canonicalArtifactProvenanceChange } from './canonical-provenance.js';
import type { ConsolidationSources } from './consolidation-sources.js';
const unknown:Provenance={originClass:'untrusted',sessionKind:'unknown',observedAt:0};
function renderAtOriginalLines(metadata:NoteMetadata,body:string,prefixLines:number){
 const standard=renderMarkdown(metadata,body);const count=parseMarkdown(standard).prefixLines;
 if(count===prefixLines)return standard;
 if(count<prefixLines){const closing=standard.indexOf('\n---\n',4);return standard.slice(0,closing)+'\n'.repeat(prefixLines-count)+standard.slice(closing);}
 return '---\n'+JSON.stringify(metadata)+'\n'.repeat(Math.max(1,prefixLines-2))+'---\n'+body;
}
function union(tags:string[]){return[...new Set(tags)].sort(compareCodePoints);}
function mergeOrigins(values:Provenance[]):Provenance{
 if(!values.length)return unknown;const priority=['owner','agent','system','untrusted'] as const;
 return{originClass:priority.findLast(origin=>values.some(value=>value.originClass===origin))!,sessionKind:values.every(value=>value.sessionKind===values[0]!.sessionKind)?values[0]!.sessionKind:'unknown',observedAt:Math.max(...values.map(value=>value.observedAt))};
}
const ordinary=(path:string)=>/^memory\/[^/.][^/]*\.md$/.test(path);
const artifact=(path:string)=>path==='MEMORY.md'||path==='DREAMS.md'||path.startsWith('memory/.dreams/session-corpus/');

/** A private file copy has no recovery authority; only its validated diff commits. */
export class DreamWorkspace{
 readonly baseline=new Map<string,string>();
 readonly documents=new Map<string,NoteDocument>();
 private release:()=>void=()=>{};
 private closed=false;
 private constructor(readonly root:string,readonly agent:string,readonly store:MarkdownStore,readonly expected:Snapshot,readonly now:Date,readonly paths?:string[]){}
 static async create(params:{scratchRoot:string;agent:string;store:MarkdownStore;expected?:Snapshot;now?:Date;paths?:string[]}){
  agentIdSchema.parse(params.agent);const scratchRoot=resolve(params.scratchRoot);const canonical=resolve(params.store.root);
  const location=relative(canonical,scratchRoot);if(location===''||(!location.startsWith('../')&&!location.startsWith('..\\')&&!location.startsWith('/')))throw new MemoryError('validation','Scratch storage must be outside canonical memory');
  await mkdir(scratchRoot,{recursive:true});const physicalRoot=await realpath(scratchRoot);const physicalLocation=relative(canonical,physicalRoot);if(physicalLocation===''||(!physicalLocation.startsWith('../')&&!physicalLocation.startsWith('..\\')&&!physicalLocation.startsWith('/')))throw new MemoryError('validation','Scratch storage resolves inside canonical memory');if((await lstat(scratchRoot)).isSymbolicLink())throw new MemoryError('forbidden','Scratch root cannot be a symlink');
  const workspace=new DreamWorkspace(await mkdtemp(join(scratchRoot,`${params.agent}-`)),params.agent,params.store,params.expected??params.store.snapshot(),params.now??new Date(),params.paths);
  workspace.release=bindDreamWorkspace(workspace.root,params.agent);
  try{await workspace.prepare();return workspace;}catch(error){await workspace.close();throw error;}
 }
 private async prepare(){
  const prefix=`agents/${this.agent}/`;const wanted=this.paths?new Set(this.paths):undefined;
  if(wanted)for(const[path,bytes]of this.expected)if(path.startsWith(prefix+'.state/records/short-term-recall/')){const record=decodeRecord(bytes);if(record.agent!==this.agent)throw new MemoryError('storage','Recall source agent mismatch');const value=record.value as {path?:unknown};if(typeof value?.path==='string')wanted.add(value.path);}
  const repository=new NoteRepository(this.store);const {documents,diagnostics}=repository.list(this.agent,this.expected);const excluded=new Set(diagnostics.map(value=>value.path));
  for(const doc of documents)if(!wanted||wanted.has(doc.path))this.documents.set(doc.path,doc);
  if(!wanted&&this.expected.has(prefix+'DREAMS.md'))this.documents.set('DREAMS.md',repository.read(this.agent,'DREAMS.md',this.expected));
  for(const[fullPath,bytes]of this.expected){
   if(!fullPath.startsWith(prefix))continue;const path=fullPath.slice(prefix.length);if(excluded.has(path))continue;
   if(wanted&&!wanted.has(path)&&!/^\.state\/records\/(short-term-recall|short-term-phase-signals|short-term-meta|memory-entry-origins|memory-session-tombstones|memory-host\.events|memory-host\.event-cursors)\//.test(path))continue;
   // Unrecognized source files never become implicit trusted daily inputs.
   if(ordinary(path)&&!this.documents.has(path))continue;
   const view=this.documents.get(path)?.parserView??bytes;
   await writeFile(await safePath(this.root,path,true),view,{encoding:'utf8',mode:0o600});this.baseline.set(path,view);
  }
  if(!wanted)for(const doc of this.documents.values())if(ordinary(doc.path))await recordMemoryArtifactWriteProvenance({workspaceDir:this.root,relativePath:doc.path,contentBefore:doc.parserView,contentAfter:doc.parserView,originClass:doc.metadata.provenance.originClass==='owner'||doc.metadata.provenance.originClass==='agent'?'agent':'untrusted',observedAt:doc.metadata.provenance.observedAt});
 }
 private async files(){
  const files=new Map<string,string>();
  const visit=async(path:string)=>{
   for(const entry of await readdir(path,{withFileTypes:true})){
    const fullPath=join(path,entry.name);const name=relative(this.root,fullPath).replaceAll('\\','/');
    if(entry.isSymbolicLink())throw new MemoryError('forbidden','Dream output contains a symlink');
    if(name==='.runtime')continue;
    if(entry.isDirectory()){await visit(fullPath);continue;}
    if(!entry.isFile()||!entry.name.endsWith('.md'))throw new MemoryError('storage','Unexpected non-Markdown dream output');
    files.set(name,new TextDecoder('utf-8',{fatal:true}).decode(await readFile(await safePath(this.root,name))));
   }
  };await visit(this.root);return files;
 }
 async changes(plans:ConsolidationSources[]=[]){
  if(this.closed)throw new MemoryError('not_ready','Dream workspace is closed');
  const files=await this.files();const changes=new Map<string,string|null>();const prefix=`agents/${this.agent}/`;
  const recalls=await readShortTermRecallEntries({workspaceDir:this.root,nowMs:this.now.getTime()});const recalled=new Map(recalls.map(entry=>[entry.key,entry]));
  const timestamp=this.now.toISOString();const authored:Provenance={originClass:'agent',sessionKind:'unknown',observedAt:this.now.getTime()};
  for(const[path,view]of [...files].sort(([a],[b])=>compareCodePoints(a,b))){
   // Conversation excerpts are a per-run processing buffer. AgentsView owns
   // durable transcripts; never publish this corpus into shared memory.
   if(path.startsWith('memory/.dreams/session-corpus/'))continue;
   if(this.baseline.get(path)===view)continue;
   if(path.startsWith('.state/')){
    const record=decodeRecord(view);if(record.agent!==this.agent)throw new MemoryError('forbidden','Dream state belongs to another agent');changes.set(prefix+path,view);continue;
   }
   const previous=this.documents.get(path);let content=view;
   const entryDaily=/^memory[/][0-9]{4}-[0-9]{2}-[0-9]{2}[.]md$/.test(path)&&previous?.entryArtifact===true;
   if(ordinary(path)&&!entryDaily){
    const leading=previous?parseMarkdown(previous.content).prefixLines:0;
    if(leading&&!view.startsWith('\n'.repeat(leading)))throw new MemoryError('storage','Dream output changed the protected metadata line offsets');
    const metadata:NoteMetadata=previous?{...previous.metadata,updated_at:timestamp}:{schema_version:1,id:randomUUID(),agent_id:this.agent,tags:[],created_at:timestamp,updated_at:timestamp,provenance:{...authored,originClass:'system'}};
    content=previous?(leading?renderAtOriginalLines(metadata,view.slice(leading),leading):view):renderMarkdown(metadata,view);
   }else if(artifact(path)||entryDaily){
    const priorMetadata=previous?.entries??[];const previousEntries=artifactEntries(path,previous?.body??'');
    const appliedPlans=plans.filter(plan=>plan.content===view);
    const entries:EntryMetadata[]=artifactEntries(path,view).map(entry=>{
     const unchanged=priorMetadata.find(value=>value.key===entry.key&&value.text_hash===entry.text_hash);if(unchanged)return unchanged;
     const sourceRecords=recalls.filter(value=>(path==='MEMORY.md'?value.key===entry.key:value.path===path&&value.startLine<=entry.endLine&&value.endLine>=entry.startLine));
     const inherited:EntryMetadata[]=[];
     for(const plan of appliedPlans)for(const op of plan.operations)if(op.candidateKey===entry.key||entry.text===op.resultEntry){
      const candidate=recalled.get(op.candidateKey);if(candidate&&!sourceRecords.includes(candidate))sourceRecords.push(candidate);
      for(const prior of previousEntries)if(op.priorEntries.includes(prior.text)){const metadata=priorMetadata.find(value=>value.key===prior.key&&value.text_hash===prior.text_hash);if(metadata)inherited.push(metadata);}
     }
     const sourceTags=sourceRecords.flatMap(record=>{
      const doc=this.documents.get(record.path);if(!doc)return[];
      if(!doc.entryArtifact||!isDailyNotePath(doc.path))return doc.metadata.tags;
      return artifactEntries(doc.path,doc.body).filter(source=>source.startLine<=record.endLine&&source.endLine>=record.startLine).flatMap(source=>doc.entries.find(value=>value.key===source.key&&value.text_hash===source.text_hash)?.tags??[]);
     });
     return{key:entry.key,text_hash:entry.text_hash,tags:union([...sourceTags,...inherited.flatMap(value=>value.tags)]),provenance:path==='DREAMS.md'?authored:mergeOrigins([...sourceRecords.map(value=>value.provenance??unknown),...inherited.map(value=>value.provenance)]),sources:union([...sourceRecords.map(value=>value.path),...inherited.flatMap(value=>value.sources)])};
    });
    const metadata:NoteMetadata={schema_version:1,id:previous?.metadata.id??randomUUID(),agent_id:this.agent,tags:union(entries.flatMap(entry=>entry.tags)),created_at:previous?.metadata.created_at??timestamp,updated_at:timestamp,provenance:mergeOrigins(entries.map(entry=>entry.provenance))};
    changes.set(prefix+`.state/artifacts/${sha256(path)}.md`,encodeRecord(this.agent,'artifact',path,entryDaily?journalArtifactPayload(metadata,entries,content):{...metadata,entries}));
   }else if(!/^memory\/dreaming\/(light|rem|deep)\/\d{4}-\d{2}-\d{2}\.md$/.test(path))throw new MemoryError('forbidden','Unexpected dream artifact path');
   changes.set(prefix+path,content);
   const provenance=previous?.metadata.provenance??authored;
   const ledger=canonicalArtifactProvenanceChange({agent:this.agent,path,before:previous?.parserView??'',after:ordinary(path)&&!entryDaily?parseMarkdown(content).parserView:content,provenance,snapshot:this.expected});if(ledger)changes.set(...ledger);
  }
  for(const path of this.baseline.keys())if(path.startsWith('memory/.dreams/session-corpus/')||!files.has(path))changes.set(prefix+path,null);
  return changes;
 }
 async commit(plans:ConsolidationSources[]=[]){const changes=await this.changes(plans);await this.store.commitAgentSnapshot(this.agent,this.expected,changes);return changes.size;}
 async close(){if(this.closed)return;this.closed=true;this.release();await rm(this.root,{recursive:true,force:true});}
}
