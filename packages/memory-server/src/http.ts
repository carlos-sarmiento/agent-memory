import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { SessionRepository } from './sessions.js';
import * as api from '@oripoto/memory-client';
import { MemoryError, type NoteRepository, type SearchIndex, sha256 } from '@oripoto/memory-core';
export interface AgentCredential { token: string; timezone?: string }
export interface HttpOptions {
  notes: NoteRepository; index: SearchIndex; agents: Record<string,AgentCredential>;
  contextMaxChars?: number;
  sessions?: SessionRepository;
  status?: (agent:string)=>Promise<unknown>;
  /** Optional lifecycle adapter; ingestion is added by the service controller. */
  additionalRoute?: (agent:string,request:IncomingMessage,path:string)=>Promise<unknown>;
}
const digest=(value:string)=>createHash('sha256').update(value).digest();
function encode(response:ServerResponse,status:number,value:unknown){
 const bytes=JSON.stringify(value);response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});response.end(bytes);
}
async function body(request:IncomingMessage){
 const chunks:Buffer[]=[];let bytes=0;
 for await(const part of request){const chunk=Buffer.from(part);bytes+=chunk.length;if(bytes>2*1024*1024)throw new MemoryError('too_large','Request exceeds 2 MiB');chunks.push(chunk);}
 if(!bytes)throw new MemoryError('validation','JSON body required');
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{throw new MemoryError('validation','Invalid UTF-8 JSON');}
}
function calendarDay(timezone:string,now:Date){
 const parts=new Intl.DateTimeFormat('en-US',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
 const pick=(type:string)=>parts.find(part=>part.type===type)!.value;return `${pick('year')}-${pick('month')}-${pick('day')}`;
}
function context(options:HttpOptions,agent:string){
 const now=new Date();const today=calendarDay(options.agents[agent]!.timezone??'America/Chicago',now);const yesterday=new Date(Date.parse(today+'T12:00:00Z')-86400000).toISOString().slice(0,10);
 const snapshot=options.notes.store.snapshot();const parts:string[]=[];const revisions:string[]=[];let truncated=false;let remaining=options.contextMaxChars??12000;
 for(const path of ['MEMORY.md',`memory/${today}.md`,`memory/${yesterday}.md`]){
  if(!snapshot.has(`agents/${agent}/${path}`))continue;
  const note=options.notes.read(agent,path,snapshot);revisions.push(note.revision);
  const text=`\n[Memory from ${agent}: ${path}]\n${note.body}`;const points=Array.from(text);
  parts.push(points.slice(0,remaining).join(''));if(points.length>remaining)truncated=true;remaining=Math.max(0,remaining-points.length);
 }
 return {agent_id:agent,text:parts.join(''),truncated,revision:sha256(JSON.stringify(revisions)),generated_at:now.toISOString()};
}
export function createMemoryHttpServer(options:HttpOptions){
 const tokens=Object.entries(options.agents).map(([agent,credential])=>{
  api.agentId.parse(agent);if(credential.token.length<43||/[\r\n]/.test(credential.token))throw new Error('Agent tokens must encode at least 32 random bytes');
  return {agent,hash:digest(credential.token)};
 });
 if(!tokens.length)throw new Error('At least one named agent required');
 if(new Set(tokens.map(value=>value.hash.toString('hex'))).size!==tokens.length)throw new Error('Agent tokens must be unique');
 const server=createServer((request,response)=>{void(async()=>{
  const url=new URL(request.url??'/','http://memory.local');
  if(url.search)throw new MemoryError('validation','Query parameters are not supported');
  if(request.method==='GET'&&(url.pathname==='/health'||url.pathname==='/ready')){encode(response,200,{ready:true});return;}
  const authorization=request.headers.authorization??'';const supplied=digest(authorization.startsWith('Bearer ')?authorization.slice(7):'');
  let agent:string|undefined;for(const token of tokens)if(timingSafeEqual(supplied,token.hash))agent=token.agent;
  if(!agent)throw new MemoryError('authentication','Invalid memory credential');
  if(!url.pathname.startsWith('/v1/'))throw new MemoryError('not_found','Unknown route');
  const path=url.pathname.slice(4);let value:unknown;
  const cancelled=new AbortController();request.on('aborted',()=>cancelled.abort());response.on('close',()=>{if(!response.writableEnded)cancelled.abort();});
  const own=(requested:string|undefined)=>{const target=requested??agent!;if(!options.agents[target])throw new MemoryError('validation','Unknown agent');return target;};
  const requestId=()=>{const key=request.headers['idempotency-key'];if(typeof key!=='string'||!key||key.length>256)throw new MemoryError('validation','Idempotency-Key required (1–256 characters)');return key;};
  if(request.method==='GET'){
   if(request.headers['content-length']&&request.headers['content-length']!=='0')throw new MemoryError('validation','GET does not accept a body');
   if(path==='identity')value={agent_id:agent,api_version:1};
   else if(path==='agents')value={agents:tokens.map(value=>value.agent).sort()};
   else if(path==='context')value=context(options,agent);
   else if(/^sessions\/[^/]+\/cursor$/.test(path)&&options.sessions){let id;try{id=decodeURIComponent(path.split('/')[1]!);}catch{throw new MemoryError('validation','Invalid encoded session ID');}value=options.sessions.cursor(agent,id);}
   else if(path==='status'&&options.status)value=await options.status(agent);
   else if(options.additionalRoute)value=await options.additionalRoute(agent,request,path);
   else throw new MemoryError('not_found','Unknown route');
  }else if(request.method==='POST'){
   if(!request.headers['content-type']?.startsWith('application/json'))throw new MemoryError('validation','Content-Type must be application/json');
   if(path==='search')value=await options.index.search(agent,api.searchRequest.parse(await body(request)),cancelled.signal);
   else if(path==='sessions/events'&&options.sessions)value=await options.sessions.accept(agent,api.sessionEventsRequest.parse(await body(request)));
   else if(path==='get'){const input=api.getRequest.parse(await body(request));value=options.notes.get(own(input.agent),input.path,input);}
   else if(path==='write'){const input=api.writeRequest.parse(await body(request));value=await options.notes.write(agent,input,requestId(),{timezone:options.agents[agent]!.timezone});}
   else if(path==='delete'){const input=api.deleteRequest.parse(await body(request));value=await options.notes.delete(agent,input.path,input.expected_revision,requestId());}
   else if(options.additionalRoute)value=await options.additionalRoute(agent,request,path);
   else throw new MemoryError('not_found','Unknown route');
  }else throw new MemoryError('validation','Unsupported HTTP method');
  encode(response,200,value);
 })().catch(error=>{
  if(response.destroyed)return;
  if(error instanceof z.ZodError){encode(response,400,{error:{code:'validation',message:'Request does not match the API schema',retryable:false}});return;}
  if(error instanceof MemoryError){encode(response,error.status,{error:{code:error.code,message:error.message,retryable:error.status===429||error.status===503}});return;}
  encode(response,500,{error:{code:'storage',message:'Memory operation failed',retryable:false}});
 });});
 server.requestTimeout=30000;server.headersTimeout=10000;
 return server;
}
