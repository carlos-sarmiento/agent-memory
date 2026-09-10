import { MemoryError } from '../errors.js';
import { NoteRepository } from '../storage/notes.js';
import { MarkdownStore } from '../storage/store.js';
import { encodeRecord,decodeRecord,sha256 } from '../storage/markdown.js';
import { DreamWorkspace } from './workspace.js';
import { recordShortTermRecalls } from '../upstream/short-term-promotion-record.js';
import type { RecallRequest } from '../search/index.js';
export function createSearchRecallRecorder(params:{store:MarkdownStore;scratchRoot:string;timezone?:(agent:string)=>string|undefined}){
 return async(request:RecallRequest):Promise<boolean>=>{
  const own=request.matches.filter(result=>result.match.agent_id===request.caller);
  const path=`agents/${request.caller}/.state/records/search-receipts/${sha256(request.requestId)}.md`;const requestHash=sha256(JSON.stringify(request.input));
  const previous=request.snapshot.get(path);
  if(previous){const record=decodeRecord(previous);const value=record.value as {request_hash?:unknown;recorded?:unknown};if(record.agent!==request.caller||record.namespace!=='search-receipt'||record.key!==request.requestId||value.request_hash!==requestHash)throw new MemoryError('conflict','Idempotency key reused for a different search');return value.recorded===true;}
  if(!own.length)return false;
  request.signal?.throwIfAborted();
  const scratch=await DreamWorkspace.create({store:params.store,scratchRoot:params.scratchRoot,agent:request.caller,expected:request.snapshot,paths:own.map(result=>result.match.path)});
  try{
   await recordShortTermRecalls({workspaceDir:scratch.root,query:request.input.query,timezone:params.timezone?.(request.caller),results:own.map(({match,chunk})=>({path:match.path,startLine:match.start_line,endLine:match.end_line,score:match.score,snippet:match.snippet,source:'memory' as const,provenance:chunk.provenance}))});
   const changes=await scratch.changes();request.signal?.throwIfAborted();
   changes.set(path,encodeRecord(request.caller,'search-receipt',request.requestId,{request_hash:requestHash,recorded:true}));
   await params.store.mutate(current => {
    request.signal?.throwIfAborted();
    const prefix=`agents/${request.caller}/`;
    // Validate the actual scratch read/write set, not unrelated session ingestion.
    const notes=new NoteRepository(params.store);
    for(const {match} of own)if(notes.read(request.caller,match.path,current).revision!==match.revision)throw new MemoryError('conflict','Recalled document changed before commit');
    // New relevant records can affect upstream pruning and sequence allocation.
    const relevant=/^\.state\/records\/(short-term-recall|short-term-phase-signals|short-term-meta|memory-entry-origins|memory-session-tombstones|memory-host\.events|memory-host\.event-cursors)\//;
    for(const path of current.keys())if(path.startsWith(prefix)&&relevant.test(path.slice(prefix.length))&&!request.snapshot.has(path))throw new MemoryError('conflict','Recall state changed before commit');
    for(const relative of scratch.baseline.keys()){
     const path=prefix+relative;
     if(current.get(path)!==request.snapshot.get(path))throw new MemoryError('conflict','Recall source changed before commit');
    }
    for(const path of changes.keys()){
     if(!path.startsWith(prefix))throw new MemoryError('forbidden','Recall cannot modify another namespace');
     if(current.get(path)!==request.snapshot.get(path))throw new MemoryError('conflict','Recall state changed before commit');
    }
    return {changes,result:undefined};
   });return true;
  }finally{await scratch.close();}
 };
}
