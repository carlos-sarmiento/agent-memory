import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
const assets = new URL('../../dist/ui/', import.meta.url).pathname;
const state = { statusFail: false, notesFail: false, noteFail: false, historyFail: false, jobsFail: false, actionsFail: false, personal: false, emptyAgents: false, empty: false, delay: 0 };
const jobs = [
 { id: '12345678-1234-4234-8234-123456789abd', operation: 'snapshot', state: 'succeeded', created_at: '2026-10-03T04:00:00Z', result: { reason: 'Synthetic global snapshot job' } },
 { id: '12345678-1234-4234-8234-123456789abe', operation: 'reindex', state: 'succeeded', created_at: '2026-10-03T04:00:00Z', result: { reason: 'Synthetic global reindex job' } },
 { id: '12345678-1234-4234-8234-123456789abf', operation: 'dream', target: 'alpha', state: 'succeeded', created_at: '2026-10-03T04:00:00Z', result: { reason: 'Synthetic alpha dream job' } },
 { id: '12345678-1234-4234-8234-123456789ac0', operation: 'dream', target: 'beta', state: 'failed', created_at: '2026-10-03T04:00:00Z', error: 'Synthetic beta dream job failed' },
];
const agents = ['alpha', 'beta', 'fixture-agent-with-a-long-label'];
const content = agent => ['# Synthetic ' + agent + ' memory', '', Array.from({length:100}, (_,i) => ['## Section ' + (i+1), '', '- This is synthetic fixture content for long-document scroll verification.', '- Not live memory data.', ''].join(String.fromCharCode(10))).join(String.fromCharCode(10))].join(String.fromCharCode(10));
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Synthetic Shared Memory fixture</title><link rel="stylesheet" href="/ui/assets/dashboard.css"></head><body><section id="root" aria-label="Shared Memory application"></section><script type="module" src="/ui/assets/dashboard.js"></script></body></html>';
const csp = "default-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
function send(res, status, type, value) { res.writeHead(status, {'content-type':type,'content-security-policy':csp,'cache-control':'no-store','x-memory-test-fixture':'astryx-synthetic'}); res.end(value); }
function json(res, value, status=200) { send(res,status,'application/json',JSON.stringify(value)); }
async function body(req) { let s=''; for await(const chunk of req)s+=chunk; return JSON.parse(s||'{}'); }
createServer(async (req,res) => { try {
 const u = new URL(req.url,'http://fixture');
 if(u.pathname === '/__fixture/state') { if(req.method==='POST'){const b=await body(req);for(const k of Object.keys(state))if(k in b)state[k]=k==='delay'?Math.max(0,Math.min(5000,Number(b[k]))):!!b[k];}return json(res,state); }
 if(u.pathname==='/ui/'||u.pathname==='/')return send(res,200,'text/html',html);
 if(u.pathname.startsWith('/ui/assets/')) { const name=u.pathname.slice(11);if(!/^[a-zA-Z0-9_.-]+$/.test(name))return json(res,{error:{message:'Invalid fixture asset'}},400);const p=resolve(assets,name);const bytes=await readFile(p);return send(res,200,name.endsWith('.css')?'text/css':name.endsWith('.js')?'text/javascript':name.endsWith('.woff2')?'font/woff2':'application/octet-stream',bytes);}
 if(!u.pathname.startsWith('/ui/api/'))return json(res,{error:{message:'Unknown fixture route'}},404);
 if(state.delay)await new Promise(r=>setTimeout(r,state.delay));
 const fail = key => {if(state[key]){json(res,{error:{message:'Synthetic '+key.replace('Fail','')+' unavailable'}},503);return true;}return false;};
 if(u.pathname==='/ui/api/status'){if(fail('statusFail'))return;return json(res,{ready:true,agents:state.emptyAgents?[]:state.personal?['carlos',...agents]:agents,index:{ready:true,documents:180},dreaming:Object.fromEntries(agents.map(a=>[a,{enabled:true,running:false}])),scheduler:{enabled:true},snapshots:{enabled:true},reconciliation:{last_error:null,diagnostics:[]}});}
 if(u.pathname==='/ui/api/jobs'){if(fail('jobsFail'))return;const selected = u.searchParams.get('agent');return json(res,{jobs:state.empty?[]:jobs.filter(job => selected === null || job.operation !== 'dream' || (job.target ?? job.result?.agent) === selected)});}
 if(u.pathname==='/ui/api/csrf')return json(res,{token:'synthetic-csrf-token',expires_at:new Date(Date.now()+3600000).toISOString()});
 if(u.pathname==='/ui/api/actions'){if(req.headers['x-csrf-token']!=='synthetic-csrf-token')return json(res,{error:{code:'csrf_token_invalid',message:'Synthetic CSRF token missing'}},403);if(fail('actionsFail'))return;const b=await body(req);const id=randomUUID();jobs.unshift({id,operation:b.operation,state:'succeeded',created_at:new Date().toISOString(),result:{reason:'Synthetic action only'}});return json(res,{job_id:id},202);}
 const m=/^\/ui\/api\/agents\/([^/]+)\/(notes|changes|dreams|activity)(?:\/(.*))?$/.exec(u.pathname);
 if(m){const agent=decodeURIComponent(m[1]);
  if(m[2]==='activity'&&!m[3]){if(fail('historyFail'))return;const schedule={enabled:true,running:false,queued:false,frequency:'0 3 * * *',timezone:'UTC'};return json(res,{agent_id:agent,schedule,last_run:null,latest_occurrence:null,runs:state.empty?[]:[{id:'12345678-1234-4234-8234-1234567890'+(agent==='beta'?'b2':'a1'),trigger:'scheduled',scheduled_at:'2026-10-03T03:00:00Z',started_at:'2026-10-03T03:00:00Z',completed_at:'2026-10-03T03:01:00Z',state:'succeeded',attempts:1,candidates:2,applied:1,degraded:0,file_count:1,local_date:'2026-10-02',run_id:'12345678-1234-4234-8234-123456789abc',reason:'Synthetic '+agent+' dream activity'}]});}
  if(m[2]==='notes'&&!m[3]){if(fail('notesFail'))return;return json(res,{agent_id:agent,notes:state.empty?[]:Array.from({length:60},(_,i)=>({path:i===0?'MEMORY.md':'memory/fixture-'+String(i).padStart(2,'0')+'-long-document-title-for-layout-verification.md',id:'note-'+i,tags:['synthetic','verification'],updated_at:'2026-10-03T04:00:00Z',lines:400}))});}
  if(m[2]==='notes'){if(fail('noteFail'))return;return json(res,{agent_id:agent,path:Buffer.from(m[3],'base64url').toString('utf8'),content:content(agent),revision:'a'.repeat(64),tags:['synthetic','verification']});}
  if(fail('historyFail'))return;const date=m[2]==='changes'?(u.searchParams.get('date')||m[3]||'2026-10-02'):'2026-10-02';const files=state.empty?[]:[{path:'agents/'+agent+'/MEMORY.md',operation:'modified',before:content(agent).replace('memory','earlier memory'),after:content(agent)}];const run={run_id:'12345678-1234-4234-8234-123456789abc',agent,trigger:'manual',scheduled_at:null,started_at:'2026-10-03T03:00:00Z',completed_at:'2026-10-03T03:01:00Z',local_date:date,candidates:2,applied:1,degraded:0,file_count:files.length};return json(res,m[2]==='dreams'?{...run,files}:{agent_id:agent,date,dates:state.empty?[]:['2026-10-02','2026-10-01'],runs:state.empty?[]:[run],files});
 }
 return json(res,{error:{message:'Unknown synthetic API route'}},404);
 }catch(e){json(res,{error:{message:'Synthetic fixture error: '+e.message}},500);} }).listen(Number(process.env.PORT ?? 4388),process.env.HOST ?? '127.0.0.1',()=>console.log('Synthetic fixture listening; no production integrations'));
