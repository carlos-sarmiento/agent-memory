import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isMcpDiscovery, revocationNotice, type createNebartva } from './nebartva.js';
import { handleMemoryMcp } from './mcp.js';
import { buildContext } from './context.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { SessionRepository } from './sessions.js';
import * as api from '@oripoto/memory-client';
import { MemoryError, type NoteRepository, type SearchIndex } from '@oripoto/memory-core';
import { handleDashboard, type DashboardOptions } from './dashboard.js';
import type { AdminJobs } from './admin.js';
import { CARLOS_AGENT_ID, scopeForCarlos, assertCarlosFactWrite, requestTargetsCarlos } from './carlos.js';
export interface AgentCredential { token?: string; timezone?: string }
export interface HttpOptions {
  nebartva?: ReturnType<typeof createNebartva>;
  notes: NoteRepository; index: SearchIndex; agents: Record<string,AgentCredential>;
  contextMaxChars?: number;
  mcp?: { enabled: boolean; allowed_origins: string[] };
  ready?: () => boolean;
  sessions?: SessionRepository;
  status?: (agent:string)=>Promise<unknown>;
  dashboard?: DashboardOptions;
  /** Optional lifecycle adapter for pre-compaction checkpoints. */
  additionalRoute?: (agent:string,request:IncomingMessage,path:string)=>Promise<unknown>;
  /** Manual dream trigger (DreamRunner.run); absent when dreaming is disabled. */
  dream?: (agent: string) => Promise<unknown>;
  /** Shared admin job queue; required for the public dream route. */
  jobs?: AdminJobs;
}
const digest=(value:string)=>createHash('sha256').update(value).digest();
function encode(response:ServerResponse,status:number,value:unknown){
 const bytes=JSON.stringify(value);response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});response.end(bytes);
}
const bodies = new WeakMap<IncomingMessage, Buffer>();
async function rawBody(request: IncomingMessage): Promise<Buffer> {
 const existing = bodies.get(request); if(existing) return existing;
 const chunks:Buffer[]=[];let bytes=0;
 for await(const part of request){const chunk=Buffer.from(part);bytes+=chunk.length;if(bytes>2*1024*1024)throw new MemoryError('too_large','Request exceeds 2 MiB');chunks.push(chunk);}
 const result=Buffer.concat(chunks); bodies.set(request,result);return result;
}
// The OpenAPI document (api/openapi.json) is public at this exact path.
const OPENAPI_PATH='/.well-known/openapi.json';
// Standard Nebartva callbacks on the origin root.
const WELL_KNOWN_VALIDATE='/.well-known/nebartva/validate', WELL_KNOWN_REVOCATIONS='/.well-known/nebartva/revocations';
const REVOCATION_MAX_BYTES=16*1024;
async function callbackBody(request: IncomingMessage, limit: number) {
 const chunks:Buffer[]=[];let bytes=0;
 for await(const part of request){const chunk=Buffer.from(part);bytes+=chunk.length;if(bytes>limit)throw new MemoryError('too_large',`Request exceeds ${limit} bytes`);chunks.push(chunk);}
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{throw new MemoryError('validation','Invalid UTF-8 JSON');}
}
async function body(request: IncomingMessage) {
 const bytes=await rawBody(request);
 if(!bytes.length)throw new MemoryError('validation','JSON body required');
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{throw new MemoryError('validation','Invalid UTF-8 JSON');}
}
export function createMemoryHttpServer(options:HttpOptions){
 const openApiDocument=JSON.stringify(api.memoryOpenApi());
 const tokens=Object.entries(options.agents).map(([agent,credential])=>{
  api.agentId.parse(agent);if(options.nebartva)return {agent,hash:digest('')};if(!credential.token || credential.token.length<43||/[\r\n]/.test(credential.token))throw new Error('Agent tokens must encode at least 32 random bytes');
  return {agent,hash:digest(credential.token)};
 });
 if(!options.nebartva&&!tokens.length)throw new Error('At least one named agent required');
 if(!options.nebartva && new Set(tokens.map(value=>value.hash.toString('hex'))).size!==tokens.length)throw new Error('Agent tokens must be unique');
 const server=createServer((request,response)=>{void(async()=>{
  const url=new URL(request.url??'/','http://memory.local');
  const scopedJobs=request.method==='GET'&&url.pathname==='/ui/api/jobs'&&[...url.searchParams.keys()].length===1&&url.searchParams.has('agent');
  if(url.search&&!(request.method==='GET'&&url.pathname==='/v1/context')&&!scopedJobs)throw new MemoryError('validation','Query parameters are not supported');
  if(url.pathname===OPENAPI_PATH){
   if(request.method!=='GET'&&request.method!=='HEAD'){response.setHeader('Allow','GET, HEAD');encode(response,405,{error:{code:'validation',message:'The OpenAPI document accepts GET and HEAD only',retryable:false}});return;}
   response.writeHead(200,{'content-type':'application/json','cache-control':'public, max-age=300','x-content-type-options':'nosniff'});response.end(request.method==='HEAD'?undefined:openApiDocument);return;
  }
  if(request.method==='GET'&&(url.pathname==='/health'||url.pathname==='/ready')){const ready=options.ready?.()??true;encode(response,url.pathname==='/ready'&&!ready?503:200,{ready});return;}
  if(url.pathname==='/ui'||url.pathname.startsWith('/ui/')){if(!options.dashboard)throw new MemoryError('not_found','Unknown route');await handleDashboard(request,response,url,options.dashboard);return;}
  if((url.pathname===WELL_KNOWN_VALIDATE||url.pathname===WELL_KNOWN_REVOCATIONS) && options.nebartva){
   if(request.method!=='POST'){response.setHeader('Allow','POST');encode(response,405,{error:{code:'validation',message:'Nebartva callbacks accept POST only',retryable:false}});return;}
   if(url.pathname===WELL_KNOWN_VALIDATE){encode(response,200,options.nebartva.validate(request,await body(request)));return;}
   options.nebartva.authenticateCallback(request);revocationNotice.parse(await callbackBody(request,REVOCATION_MAX_BYTES));
   response.writeHead(204,{'cache-control':'no-store','x-content-type-options':'nosniff'});response.end();return;
  }
  const authorization=request.headers.authorization??'';const supplied=digest(authorization.startsWith('Bearer ')?authorization.slice(7):'');
  let agent:string|undefined;
  // One Nebartva decision per request: carlos targets (and the carlos identity) ask for memory.carlos instead of memory.access.
  let carlosGranted=false;
  if(options.nebartva){const raw=await rawBody(request);
   const discovery=url.pathname.startsWith('/mcp')&&isMcpDiscovery(request.method??'',url.pathname,raw);
   carlosGranted=!discovery&&(requestTargetsCarlos(request.method??'',url.pathname,url.searchParams,raw)||options.nebartva.claimedAgent(request)===CARLOS_AGENT_ID);
   agent=carlosGranted?await options.nebartva.authenticateCarlos(request,raw):await options.nebartva.authenticate(request,raw);}
  else for(const token of tokens)if(timingSafeEqual(supplied,token.hash))agent=token.agent;
  if(!agent)throw new MemoryError('authentication','Invalid memory credential');
  if(options.nebartva){
   // The carlos namespace exists even before anything is written to it; no agent authenticates as carlos to register it.
   for(const name of [agent,CARLOS_AGENT_ID]){if(!Object.hasOwn(options.agents,name))options.agents[name]={timezone:'UTC'};options.index.registerAgent(name);}
   for(const known of options.index.agents)if(!Object.hasOwn(options.agents,known))options.agents[known]={timezone:'UTC'};
  }
  if(options.ready&&!options.ready())throw new MemoryError('not_ready','Memory service is not ready');
  const requireCarlos=async()=>{if(!carlosGranted)throw new MemoryError('forbidden','Nebartva memory.carlos grant required');};
  const discovery=url.pathname==='/mcp'&&isMcpDiscovery(request.method??'',url.pathname,await rawBody(request));
  if(agent===CARLOS_AGENT_ID&&!discovery)await requireCarlos();
  if(url.pathname==='/mcp' && options.mcp?.enabled){
   const origin=request.headers.origin;
   if(origin !== undefined && !options.mcp.allowed_origins.includes(origin)){encode(response,403,{error:{code:'authorization',message:'Origin is not allowed',retryable:false}});return;}
   if(request.method!=='POST'){response.setHeader('Allow','POST');encode(response,405,{error:{code:'validation',message:'Stateless MCP accepts POST only',retryable:false}});return;}
   if(!request.headers['content-type']?.startsWith('application/json'))throw new MemoryError('validation','Content-Type must be application/json');
   response.setHeader('Cache-Control','no-store');
   await handleMemoryMcp(options,agent,request,response,await body(request),await rawBody(request),carlosGranted);return;
  }
  if(!url.pathname.startsWith('/v1/'))throw new MemoryError('not_found','Unknown route');
  const path=url.pathname.slice(4);let value:unknown;
  const cancelled=new AbortController();request.on('aborted',()=>cancelled.abort());response.on('close',()=>{if(!response.writableEnded)cancelled.abort();});
  const own=(requested:string|undefined)=>{const target=requested??agent!;if(!Object.hasOwn(options.agents,target))throw new MemoryError('validation','Unknown agent');return target;};
  const requestId=()=>{const key=request.headers['idempotency-key'];if(typeof key!=='string'||!key||key.length>256)throw new MemoryError('validation','Idempotency-Key required (1–256 characters)');return key;};
  if(request.method==='GET'){
   if(request.headers['content-length']&&request.headers['content-length']!=='0')throw new MemoryError('validation','GET does not accept a body');
   if(path==='identity')value={agent_id:agent,api_version:1};
   else if(path==='agents')value={agents:Object.keys(options.agents).sort()};
   else if(path==='context'){let target=agent;const requested=url.searchParams.get('agent');
   if(requested!==null){if([...url.searchParams.keys()].length!==1)throw new MemoryError('validation','Query parameters are not supported');api.agentId.parse(requested);
   if(requested!==agent){if(!Object.hasOwn(options.agents,requested))throw new MemoryError('validation','Unknown agent');
   if(requested!==CARLOS_AGENT_ID)throw new MemoryError('forbidden','Explicit context reads are limited to self and granted carlos reads');
   target=requested;}}
   if(target===CARLOS_AGENT_ID)await requireCarlos();
   value=buildContext({notes:options.notes,agent:target,timezone:options.agents[target]!.timezone,maxChars:options.contextMaxChars});}
   else if(/^sessions\/[^/]+\/flush$/.test(path)&&options.sessions){let id;try{id=decodeURIComponent(path.split('/')[1]!);}catch{throw new MemoryError('validation','Invalid encoded session ID');}value=options.sessions.flushCheckpoint(agent,id,options.agents[agent]!.timezone);}
   else if(path==='status'&&options.status)value=await options.status(agent);
   else if(options.additionalRoute)value=await options.additionalRoute(agent,request,path);
   else throw new MemoryError('not_found','Unknown route');
  }else if(request.method==='POST'){
   if(!request.headers['content-type']?.startsWith('application/json'))throw new MemoryError('validation','Content-Type must be application/json');
   if(path==='search'){const input=api.searchRequest.parse(await body(request));
   const scope=input.agents??'self';let carlosAuthorized=false;
   if(scope==='all')carlosAuthorized=carlosGranted;
   else if((Array.isArray(scope)&&scope.includes(CARLOS_AGENT_ID))||(scope==='self'&&agent===CARLOS_AGENT_ID)){await requireCarlos();carlosAuthorized=true;}
   value=await options.index.search(agent,{...input,agents:scopeForCarlos(scope,options.index.agents,carlosAuthorized)},cancelled.signal,requestId());}
   else if(path==='sessions/flush'&&options.sessions)value=await options.sessions.saveFlushCheckpoint(agent,api.flushCheckpointRequest.parse(await body(request)),options.agents[agent]!.timezone);
   else if(path==='get'){const input=api.getRequest.parse(await body(request));const target=own(input.agent);if(target===CARLOS_AGENT_ID)await requireCarlos();value=options.notes.get(target,input.path,input);}
   else if(path==='write'){const input=api.writeRequest.parse(await body(request));const target=own(input.agent);
   if(target!==agent&&target!==CARLOS_AGENT_ID)throw new MemoryError('forbidden','Cross-namespace writes are limited to the carlos bucket');
   if(target===CARLOS_AGENT_ID){await requireCarlos();assertCarlosFactWrite(input);}
   value=await options.notes.write(target,input,requestId(),{timezone:options.agents[target]!.timezone,indexAfterCommit:()=>options.index.acknowledgeWrite()});}
   else if(path==='delete'){const input=api.deleteRequest.parse(await body(request));const target=own(input.agent);
   if(target!==agent&&target!==CARLOS_AGENT_ID)throw new MemoryError('forbidden','Cross-namespace deletes are limited to the carlos bucket');
   if(target===CARLOS_AGENT_ID)await requireCarlos();
   value=await options.notes.delete(target,input.path,input.expected_revision,requestId());}
    else if(path==='dream'){const input=api.dreamRequest.parse(await body(request));const target=input.agent===undefined||input.agent==='self'?agent:api.agentId.parse(input.agent);
    if(target!==agent){if(!Object.hasOwn(options.agents,target))throw new MemoryError('validation','Unknown agent');
    if(target!==CARLOS_AGENT_ID)throw new MemoryError('forbidden','Cross-namespace dreaming is limited to the carlos bucket');}
    if(target===CARLOS_AGENT_ID)await requireCarlos();
    if(!options.jobs||!options.dream)throw new MemoryError('not_ready','Dreaming is not configured');
    value=await options.jobs.enqueueIdempotentDream(agent!,target,requestId(),()=>options.dream!(target));}
   else if(options.additionalRoute)value=await options.additionalRoute(agent,request,path);
   else throw new MemoryError('not_found','Unknown route');
  }else throw new MemoryError('validation','Unsupported HTTP method');
  encode(response,200,value);
 })().catch(error=>{
  if(response.destroyed||response.writableEnded)return;
  if(response.headersSent){response.destroy();return;}
  if(error instanceof z.ZodError){encode(response,400,{error:{code:'validation',message:'Request does not match the API schema',retryable:false}});return;}
  if(error instanceof MemoryError){encode(response,error.status,{error:{code:error.code,message:error.message,retryable:error.status===429||error.status===503}});return;}
  encode(response,500,{error:{code:'storage',message:'Memory operation failed',retryable:false}});
 });});
 server.requestTimeout=30000;server.headersTimeout=10000;
 return server;
}
