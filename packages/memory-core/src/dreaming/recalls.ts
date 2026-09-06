import { MemoryError } from '../errors.js';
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
   await params.store.commitAgentSnapshot(request.caller,request.snapshot,changes);return true;
  }finally{await scratch.close();}
 };
}
