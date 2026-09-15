import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { agentId } from '@oripoto/memory-client';
import { MemoryError, type NoteRepository } from '@oripoto/memory-core';
import type { AdminJobs } from './admin.js';

const agentsViewUrl = 'https://agentsview.example.com';
const mutationSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('dream'), agent: agentId }),
  z.strictObject({ operation: z.literal('reindex') }),
  z.strictObject({ operation: z.literal('snapshot') }),
]);

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>Shared Memory Observatory</title>
  <link rel="stylesheet" href="/ui/assets/dashboard.css">
</head>
<body>
  <div class="grain" aria-hidden="true"></div>
  <header class="masthead">
    <a class="wordmark" href="/ui/" aria-label="Shared Memory home"><span class="mark">SM</span><span>Shared Memory</span></a>
    <div class="live"><i></i><span id="service-state">Connecting</span></div>
  </header>
  <main>
    <section class="hero">
      <div>
        <p class="eyebrow">Memory Observatory</p>
        <h1>The quiet machinery<br>behind four minds.</h1>
      </div>
      <div class="hero-note">
        <p>Curated memory lives here. Conversation transcripts do not.</p>
        <a href="${agentsViewUrl}" target="_blank" rel="noreferrer">Open transcripts in AgentsView <span>↗</span></a>
      </div>
    </section>

    <section class="metrics" aria-label="System status">
      <article><span>INDEX</span><strong id="index-state">—</strong><small id="index-detail">Awaiting signal</small></article>
      <article><span>INGESTION</span><strong>AgentsView</strong><small>Conversations stored elsewhere</small></article>
      <article><span>SCHEDULER</span><strong id="scheduler-state">—</strong><small id="scheduler-detail">Awaiting signal</small></article>
      <article><span>SNAPSHOTS</span><strong id="snapshot-state">—</strong><small id="snapshot-detail">Awaiting signal</small></article>
    </section>

    <section class="workspace">
      <aside class="agents-panel">
        <div class="section-title"><span>01</span><h2>Agents</h2></div>
        <nav id="agent-list" aria-label="Choose an agent"></nav>
        <div class="actions">
          <button id="dream-button" class="primary" type="button">Run dream <span>↗</span></button>
          <button data-action="reindex" type="button">Reindex</button>
          <button data-action="snapshot" type="button">Snapshot</button>
        </div>
      </aside>

      <section class="notes-panel">
        <div class="section-title"><span>02</span><h2>Memory archive</h2><em id="note-count">0 notes</em></div>
        <div class="archive">
          <div id="note-list" class="note-list" aria-label="Memory notes"></div>
          <article class="reader">
            <div class="reader-head"><div><span id="reader-agent">Select an agent</span><h3 id="reader-path">Choose a memory note</h3></div><button id="copy-button" type="button" disabled>Copy</button></div>
            <pre id="reader-content">The selected note will appear here.</pre>
          </article>
        </div>
      </section>
    </section>

    <section class="jobs-panel">
      <div class="section-title"><span>03</span><h2>Recent operations</h2><button id="refresh-jobs" type="button">Refresh</button></div>
      <div id="jobs" class="jobs"></div>
    </section>
  </main>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  <script src="/ui/assets/dashboard.js" defer></script>
</body>
</html>`;

const css = `@import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@300;400;500&family=Instrument+Serif:ital@0;1&display=swap');
:root{--ink:#e9eadf;--muted:#8d9488;--line:#343b35;--panel:#151a17;--acid:#cbff4d;--rust:#da714e;--bg:#0d110f}*{box-sizing:border-box}html{background:var(--bg);color:var(--ink);font-family:"DM Mono",monospace}body{margin:0;min-height:100vh;background:radial-gradient(circle at 78% 8%,#203126 0,transparent 25%),linear-gradient(135deg,#0d110f 0%,#101512 70%,#151811 100%)}button,a{font:inherit}.grain{position:fixed;inset:0;pointer-events:none;opacity:.045;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 180 180' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.8'/%3E%3C/svg%3E")} .masthead{height:72px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;padding:0 clamp(20px,4vw,64px);position:relative}.wordmark{color:var(--ink);text-decoration:none;display:flex;align-items:center;gap:14px;font-size:12px;letter-spacing:.12em;text-transform:uppercase}.mark{border:1px solid var(--acid);color:var(--acid);padding:6px 5px;letter-spacing:0}.live{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);display:flex;align-items:center;gap:10px}.live i{width:7px;height:7px;background:var(--rust);border-radius:50%;box-shadow:0 0 12px var(--rust)}.live.ready i{background:var(--acid);box-shadow:0 0 12px var(--acid)}main{width:min(1500px,100%);margin:auto;padding:0 clamp(20px,4vw,64px) 80px}.hero{min-height:330px;display:grid;grid-template-columns:1.35fr .65fr;align-items:end;padding:64px 0 48px;border-bottom:1px solid var(--line)}.eyebrow,.section-title span{color:var(--acid);font-size:10px;letter-spacing:.18em;text-transform:uppercase}.hero h1{font:400 clamp(48px,7vw,96px)/.9 "Instrument Serif",serif;letter-spacing:-.035em;margin:20px 0 0}.hero-note{justify-self:end;max-width:360px;color:var(--muted);font-size:12px;line-height:1.8}.hero-note a{display:inline-block;color:var(--acid);margin-top:16px;text-underline-offset:5px}.metrics{display:grid;grid-template-columns:repeat(4,1fr);border-bottom:1px solid var(--line)}.metrics article{padding:28px 24px;border-right:1px solid var(--line)}.metrics article:first-child{padding-left:0}.metrics article:last-child{border:0}.metrics span{display:block;color:var(--muted);font-size:9px;letter-spacing:.16em}.metrics strong{display:block;font:400 29px "Instrument Serif",serif;margin:13px 0 5px}.metrics small{color:var(--muted);font-size:9px}.workspace{display:grid;grid-template-columns:250px 1fr;border-bottom:1px solid var(--line)}.agents-panel{border-right:1px solid var(--line);padding:38px 30px 38px 0}.section-title{display:flex;align-items:center;gap:14px;margin-bottom:28px}.section-title h2{font-size:11px;text-transform:uppercase;letter-spacing:.15em;margin:0}.section-title em{margin-left:auto;color:var(--muted);font-size:9px;font-style:normal}.section-title button{margin-left:auto}#agent-list{display:flex;flex-direction:column}.agent{appearance:none;border:0;border-bottom:1px solid var(--line);background:transparent;color:var(--muted);padding:16px 4px;text-align:left;text-transform:capitalize;cursor:pointer;display:flex;justify-content:space-between}.agent:hover,.agent.active{color:var(--ink)}.agent.active:after{content:'●';color:var(--acid);font-size:8px}.actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:28px}.actions button,.section-title button,.reader-head button{border:1px solid var(--line);background:transparent;color:var(--muted);padding:10px;cursor:pointer;font-size:10px}.actions button:hover,.section-title button:hover,.reader-head button:hover{border-color:var(--ink);color:var(--ink)}.actions .primary{grid-column:1/-1;background:var(--acid);border-color:var(--acid);color:#11160e;display:flex;justify-content:space-between}.notes-panel{padding:38px 0 38px 38px;min-width:0}.archive{display:grid;grid-template-columns:minmax(210px,320px) minmax(0,1fr);border:1px solid var(--line);min-height:500px}.note-list{border-right:1px solid var(--line);max-height:600px;overflow:auto}.note-row{display:block;width:100%;background:transparent;color:var(--muted);border:0;border-bottom:1px solid var(--line);padding:17px 18px;text-align:left;cursor:pointer}.note-row:hover,.note-row.active{background:#1b211d;color:var(--ink)}.note-row strong{display:block;font-size:10px;overflow:hidden;text-overflow:ellipsis}.note-row small{display:block;font-size:8px;margin-top:7px;color:#687068}.reader{min-width:0}.reader-head{height:78px;padding:16px 20px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center}.reader-head span{font-size:8px;text-transform:uppercase;color:var(--acid)}.reader-head h3{font-size:11px;margin:6px 0 0;overflow-wrap:anywhere}.reader pre{margin:0;padding:24px;white-space:pre-wrap;word-break:break-word;line-height:1.75;font:11px/1.75 "DM Mono",monospace;color:#c4c9bf;max-height:521px;overflow:auto}.jobs-panel{padding-top:38px}.jobs{border-top:1px solid var(--line)}.job{display:grid;grid-template-columns:110px 1fr 170px 100px;gap:16px;align-items:center;border-bottom:1px solid var(--line);padding:15px 4px;font-size:10px}.job b{text-transform:uppercase;font-weight:400}.job time,.job small{color:var(--muted)}.state-succeeded{color:var(--acid)}.state-failed{color:var(--rust)}.state-running,.state-queued{color:#f2ca52}.empty{color:var(--muted);font-size:11px;padding:24px}.toast{position:fixed;right:24px;bottom:24px;padding:14px 18px;background:var(--ink);color:var(--bg);font-size:10px;transform:translateY(100px);transition:.25s;z-index:3}.toast.show{transform:none}.toast.error{background:var(--rust);color:white}@media(max-width:850px){.hero{grid-template-columns:1fr;gap:40px}.hero-note{justify-self:start}.metrics{grid-template-columns:1fr 1fr}.metrics article:nth-child(2){border-right:0}.workspace{grid-template-columns:1fr}.agents-panel{border-right:0;border-bottom:1px solid var(--line);padding-right:0}.notes-panel{padding-left:0}.archive{grid-template-columns:1fr}.note-list{border-right:0;border-bottom:1px solid var(--line);max-height:250px}.job{grid-template-columns:90px 1fr}.job time,.job small{display:none}}@media(max-width:520px){.metrics{grid-template-columns:1fr}.metrics article{border-right:0;border-bottom:1px solid var(--line);padding-left:0}.hero{min-height:auto}.hero h1{font-size:52px}.archive{border-left:0;border-right:0}.masthead{height:60px}.job{grid-template-columns:80px 1fr}}
`;

const javascript = `'use strict';
const state={agent:null,content:'',notes:[]};const $=id=>document.getElementById(id);
function toast(message,error=false){const el=$('toast');el.textContent=message;el.className='toast show'+(error?' error':'');clearTimeout(toast.timer);toast.timer=setTimeout(()=>el.className='toast',3200)}
async function api(path,options){const response=await fetch('/ui/api'+path,{...options,headers:{'content-type':'application/json',...(options&&options.headers)}});const value=await response.json();if(!response.ok)throw new Error(value.error&&value.error.message||'Request failed');return value}
function text(id,value){$(id).textContent=value==null?'—':String(value)}
function detail(value){if(!value)return'Inactive';if(value.enabled===false)return'Disabled';return value.last_error?'Attention needed':value.running?'Running now':'Operational'}
async function loadStatus(){try{const value=await api('/status');const live=document.querySelector('.live');live.classList.toggle('ready',value.ready);text('service-state',value.ready?'Ready':'Not ready');text('index-state',value.index&&value.index.ready?'Ready':'Building');text('index-detail',value.index&&value.index.documents!=null?value.index.documents+' indexed documents':'Search projection');text('scheduler-state',value.scheduler&&value.scheduler.enabled!==false?'Active':'Disabled');text('scheduler-detail',detail(value.scheduler));text('snapshot-state',value.snapshots&&value.snapshots.enabled!==false?'Active':'Disabled');text('snapshot-detail',detail(value.snapshots));renderAgents(value.agents,value.dreaming||{})}catch(error){text('service-state','Unavailable');toast(error.message,true)}}
function renderAgents(agents,dreaming){const root=$('agent-list');root.replaceChildren(...agents.map(agent=>{const button=document.createElement('button');button.className='agent'+(state.agent===agent?' active':'');button.type='button';button.innerHTML='<span></span><small></small>';button.firstChild.textContent=agent;button.lastChild.textContent=dreaming[agent]&&dreaming[agent].running?'dreaming':'ready';button.onclick=()=>selectAgent(agent);return button}));if(!state.agent&&agents.length)selectAgent(agents[0])}
async function selectAgent(agent){state.agent=agent;document.querySelectorAll('.agent').forEach(el=>el.classList.toggle('active',el.firstChild.textContent===agent));text('reader-agent',agent+' · memory artifact');text('reader-path','Choose a memory note');text('reader-content','Loading archive…');$('copy-button').disabled=true;try{const value=await api('/agents/'+encodeURIComponent(agent)+'/notes');state.notes=value.notes;text('note-count',value.notes.length+' note'+(value.notes.length===1?'':'s'));renderNotes();if(value.notes.length)openNote(value.notes[0].path)}catch(error){text('reader-content',error.message);toast(error.message,true)}}
function encodePath(path){const bytes=new TextEncoder().encode(path);let raw='';for(const byte of bytes)raw+=String.fromCharCode(byte);return btoa(raw).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')}
function renderNotes(){const root=$('note-list');if(!state.notes.length){root.innerHTML='<p class="empty">No memory artifacts.</p>';return}root.replaceChildren(...state.notes.map(note=>{const button=document.createElement('button');button.className='note-row';button.type='button';button.innerHTML='<strong></strong><small></small>';button.firstChild.textContent=note.path;button.lastChild.textContent=(note.lines+' lines · '+note.updated_at.slice(0,10));button.onclick=()=>openNote(note.path,button);return button}))}
async function openNote(path,button){document.querySelectorAll('.note-row').forEach(el=>el.classList.toggle('active',el===button||el.firstChild.textContent===path));text('reader-path',path);text('reader-content','Loading…');try{const value=await api('/agents/'+encodeURIComponent(state.agent)+'/notes/'+encodePath(path));state.content=value.content;text('reader-content',value.content||'(empty note)');$('copy-button').disabled=false}catch(error){text('reader-content',error.message);toast(error.message,true)}}
async function loadJobs(){try{const value=await api('/jobs');const root=$('jobs');if(!value.jobs.length){root.innerHTML='<p class="empty">No operations recorded.</p>';return}root.replaceChildren(...value.jobs.map(job=>{const row=document.createElement('article');row.className='job';const operation=document.createElement('b');operation.textContent=job.operation;const status=document.createElement('span');status.className='state-'+job.state;status.textContent=job.state;const time=document.createElement('time');time.dateTime=job.created_at;time.textContent=new Date(job.created_at).toLocaleString();const note=document.createElement('small');note.textContent=job.error||job.id.slice(0,8);row.append(operation,status,time,note);return row}))}catch(error){toast(error.message,true)}}
async function action(operation){const body={operation};if(operation==='dream')body.agent=state.agent;if(operation==='dream'&&!state.agent)return;document.querySelectorAll('button').forEach(button=>button.disabled=true);try{const value=await api('/actions',{method:'POST',body:JSON.stringify(body)});toast(operation+' queued · '+value.job_id.slice(0,8));await loadJobs()}catch(error){toast(error.message,true)}finally{document.querySelectorAll('button').forEach(button=>button.disabled=false)}}
$('dream-button').onclick=()=>action('dream');document.querySelectorAll('[data-action]').forEach(button=>button.onclick=()=>action(button.dataset.action));$('refresh-jobs').onclick=loadJobs;$('copy-button').onclick=async()=>{await navigator.clipboard.writeText(state.content);toast('Note copied')};loadStatus();loadJobs();setInterval(()=>{loadStatus();loadJobs()},15000);
`;

function send(response: ServerResponse, status: number, type: string, content: string) {
  response.writeHead(status, {
    'content-type': `${type}; charset=utf-8`, 'cache-control': type === 'application/json' ? 'no-store' : 'private, max-age=300',
    'content-security-policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  });
  response.end(content);
}
function json(response: ServerResponse, status: number, value: unknown) { send(response, status, 'application/json', JSON.stringify(value)); }
async function readMutation(request: IncomingMessage) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new MemoryError('validation', 'UI mutations require JSON POST');
  const chunks: Buffer[] = []; let size = 0;
  for await (const part of request) { const chunk = Buffer.from(part); size += chunk.length; if (size > 65536) throw new MemoryError('too_large', 'UI request exceeds 64 KiB'); chunks.push(chunk); }
  if (!size) throw new MemoryError('validation', 'JSON body required');
  try { return mutationSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
  catch (error) { if (error instanceof z.ZodError) throw error; throw new MemoryError('validation', 'Invalid UI JSON'); }
}
function decodePath(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new MemoryError('validation', 'Invalid encoded note path');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'base64url')); }
  catch { throw new MemoryError('validation', 'Invalid encoded note path'); }
}

export interface DashboardOptions {
  agents: string[]; notes: NoteRepository; jobs: AdminJobs; ready: () => boolean; status: () => Record<string, unknown>;
  reindex: () => Promise<unknown>; dream: (agent: string) => Promise<unknown>; snapshot: () => Promise<unknown>;
}

export async function handleDashboard(request: IncomingMessage, response: ServerResponse, url: URL, options: DashboardOptions) {
  if (url.pathname === '/ui') { response.writeHead(308, { location: '/ui/', 'cache-control': 'no-store' }); response.end(); return; }
  if (request.method === 'GET' && url.pathname === '/ui/') { send(response, 200, 'text/html', html); return; }
  if (request.method === 'GET' && url.pathname === '/ui/assets/dashboard.css') { send(response, 200, 'text/css', css); return; }
  if (request.method === 'GET' && url.pathname === '/ui/assets/dashboard.js') { send(response, 200, 'text/javascript', javascript); return; }
  if (request.method === 'GET' && url.pathname === '/ui/api/status') { json(response, 200, { ...options.status(), agents: options.agents, ingestion: { source: 'agentsview', stores_conversations: false }, agentsview_url: agentsViewUrl }); return; }
  if (request.method === 'GET' && url.pathname === '/ui/api/jobs') { json(response, 200, { jobs: options.jobs.list() }); return; }
  const job = /^\/ui\/api\/jobs\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (request.method === 'GET' && job) { json(response, 200, options.jobs.get(job[1]!)); return; }
  const list = /^\/ui\/api\/agents\/([^/]+)\/notes$/.exec(url.pathname);
  if (request.method === 'GET' && list) {
    const agent = decodeURIComponent(list[1]!); if (!options.agents.includes(agent)) throw new MemoryError('validation', 'Unknown dashboard agent');
    const result = options.notes.list(agent); json(response, 200, { agent_id: agent, notes: result.documents.map(note => ({ path: note.path, id: note.metadata.id, tags: note.metadata.tags, updated_at: note.metadata.updated_at, lines: note.content.split('\n').length })), diagnostics: result.diagnostics }); return;
  }
  const note = /^\/ui\/api\/agents\/([^/]+)\/notes\/([^/]+)$/.exec(url.pathname);
  if (request.method === 'GET' && note) {
    const agent = decodeURIComponent(note[1]!); if (!options.agents.includes(agent)) throw new MemoryError('validation', 'Unknown dashboard agent');
    const document = options.notes.read(agent, decodePath(note[2]!)); json(response, 200, { agent_id: agent, path: document.path, content: document.content, revision: document.revision, tags: document.metadata.tags }); return;
  }
  if (url.pathname === '/ui/api/actions') {
    if (!options.ready()) throw new MemoryError('not_ready', 'Memory service is not ready');
    if (request.method !== 'POST') throw new MemoryError('validation', 'UI actions require POST');
    const input = await readMutation(request); let result: { job_id: string };
    if (input.operation === 'dream') { if (!options.agents.includes(input.agent)) throw new MemoryError('validation', 'Unknown dashboard agent'); result = await options.jobs.enqueue('dream', () => options.dream(input.agent)); }
    else if (input.operation === 'reindex') result = await options.jobs.enqueue('reindex', options.reindex);
    else result = await options.jobs.enqueue('snapshot', options.snapshot);
    json(response, 202, result); return;
  }
  throw new MemoryError('not_found', 'Unknown dashboard route');
}
