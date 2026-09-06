// Files and metadata here replace only the upstream test's OpenClaw runtime.
import { readFile,stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { sha256 } from '../src/storage/markdown.js';
import { normalizeSessionText,renderSessionExportLines } from '../src/upstream/host/session-render.js';
const metadata=new Map<string,{hookExternalContentSource?:string;channel?:string;chatType?:string}>();
export function closeOpenClawAgentDatabasesForTest(){metadata.clear();}
export function closeOpenClawStateDatabaseForTest(){metadata.clear();}
export async function upsertSessionEntry(params:{agentId:string;storePath:string;sessionKey:string;entry:{sessionId:string;updatedAt:number;hookExternalContentSource?:string}}){metadata.set(JSON.stringify([params.agentId,params.entry.sessionId,params.storePath]),params.entry);}
export function loadMemorySessionMetadata(params:{agentId:string;sessionId:string;storePath?:string}){return metadata.get(JSON.stringify([params.agentId,params.sessionId,params.storePath]));}
export function sessionPathForFile(path:string){return `sessions/${basename(path)}`;}
export function statSessionEntrySync(){throw new Error('Fixture only supports original JSONL test input');}
export async function buildSessionEntry(path:string){
 const [raw,info]=await Promise.all([readFile(path,'utf8'),stat(path)]);const content:string[]=[];const lineMap:number[]=[];const messageTimestampsMs:number[]=[];
 for(const[lineIndex,line]of raw.trimEnd().split('\n').entries()){
  const entry=JSON.parse(line);const lines=renderSessionExportLines(entry.message.role==='user'?'User':'Assistant',normalizeSessionText(entry.message.content));
  content.push(...lines);lineMap.push(...lines.map(()=>lineIndex+1));messageTimestampsMs.push(...lines.map(()=>Date.parse(entry.timestamp)));
 }
 return{content:content.join('\n'),lineMap,messageTimestampsMs,lineProvenance:[],mtimeMs:info.mtimeMs,size:info.size,hash:sha256(raw)};
}
