import {writeFile} from 'node:fs/promises';
const cfg={cdpBase:process.env.CDP_BASE_URL,fixture:process.env.FIXTURE_URL};
if(!cfg.cdpBase||!cfg.fixture)throw Error('CDP_BASE_URL and FIXTURE_URL are required');
const identity=await fetch(new URL('/__fixture/state',cfg.fixture));
if(identity.headers.get('x-memory-test-fixture')!=='astryx-synthetic')throw Error('Refusing non-synthetic fixture');
const targets=await (await fetch(cfg.cdpBase+'/json/list')).json();
const target=targets.find(t=>t.type==='page'&&t.url===cfg.fixture);
if(!target)throw Error('Synthetic fixture tab not found');
const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let seq=0;const pending=new Map();const events=[];
ws.addEventListener('message',e=>{const m=JSON.parse(String(e.data));if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}}else if(m.method==='Runtime.exceptionThrown')events.push(m.params.exceptionDetails.text);});
const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.text+': '+(r.exceptionDetails.exception?.description||''));return r.result?.value;};
const wait=async(expression,label,ms=12000)=>{const until=Date.now()+ms;while(Date.now()<until){if(await evaluate(expression))return;await new Promise(r=>setTimeout(r,75));}throw Error('Timeout: '+label);};
const fixture=async patch=>{const r=await fetch(new URL('/__fixture/state',cfg.fixture),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(patch)});if(!r.ok)throw Error('Fixture control failed');};
const navigate=async()=>{await call('Page.navigate',{url:cfg.fixture});await wait('document.readyState === "complete"','page load');};
// Every write needs a fresh token: each POST /ui/api/actions since the last navigation
// must follow its own GET /ui/api/csrf (the fixture rejects a missing token).
const csrfBeforeActions=count=>'(()=>{const r=performance.getEntriesByType("resource").filter(e=>/\\/ui\\/api\\/(csrf|actions)$/.test(new URL(e.name).pathname));const actions=r.filter(e=>e.name.endsWith("/actions"));return actions.length==='+count+'&&actions.every(a=>r.filter(e=>e.name.endsWith("/csrf")&&e.startTime<=a.startTime).length>=r.filter(e=>e.name.endsWith("/actions")&&e.startTime<=a.startTime).length);})()';
const check=async(label,expression)=>{if(!(await evaluate(expression)))throw Error('Assertion failed: '+label);console.log('PASS '+label);};
const geometry=()=>evaluate('(()=>({width:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth,pageHeadings:[...document.querySelectorAll("h1")].map(e=>e.textContent),tabs:[...document.querySelectorAll("[role=tab]")].map(e=>({text:e.textContent,selected:e.getAttribute("aria-selected"),controls:e.getAttribute("aria-controls"),exists:!!document.getElementById(e.getAttribute("aria-controls"))})),fontStatus:document.fonts.status,stylesheets:document.styleSheets.length,background:getComputedStyle(document.body).backgroundColor,regions:[...document.querySelectorAll("main,[role=tabpanel],.astryx-layout-panel,.astryx-layout-content,.astryx-layout-header")].map(e=>{const r=e.getBoundingClientRect();return {label:e.getAttribute("aria-label"),role:e.getAttribute("role"),class:e.className,x:r.x,y:r.y,width:r.width,height:r.height,scrollHeight:e.scrollHeight,clientHeight:e.clientHeight,overflowY:getComputedStyle(e).overflowY};})}))()');
await call('Runtime.enable');await call('Page.enable');await call('Page.bringToFront');
try {
 if(process.argv.includes('--probe')){console.log(JSON.stringify(await geometry(),null,2));}
 else {
  await fixture({statusFail:false,notesFail:false,noteFail:false,historyFail:false,jobsFail:false,actionsFail:false,personal:false,emptyAgents:false,empty:false,delay:0});
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await navigate();
  await wait('!![...document.querySelectorAll("[role=tab]")].find(e=>e.textContent.includes("Operations"))','corrected UI build');
  await wait('document.body.textContent.includes("MEMORY.md")','notes loaded');
  await check('single view navigation rail','document.querySelectorAll("[role=tablist]").length===1');
  await check('agent context selector present','!!document.querySelector("[role=combobox],select")');
  await check('page heading present','document.querySelectorAll("h1").length>0');
  await check('no desktop horizontal overflow','document.documentElement.scrollWidth<=innerWidth+1');
  const desktop=await geometry();
  const click=async expression=>{const point=await evaluate('(()=>{const e='+expression+';if(!e)throw Error("Missing click target");e.scrollIntoView({block:"nearest"});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()');await call('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});await call('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});};
  const button=label=>'[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==='+JSON.stringify(label)+'||e.textContent.includes('+JSON.stringify(label)+'))';
  await wait('document.body.textContent.includes("Synthetic alpha memory")','desktop reader loaded');
  await check('all tabs have unique existing panels','(()=>{const t=[...document.querySelectorAll("[role=tab]")];const ids=t.map(e=>e.getAttribute("aria-controls"));return new Set(ids).size===3&&ids.every(id=>!!document.getElementById(id));})()');
  await check('inactive panels hidden','[...document.querySelectorAll("[role=tabpanel]")].filter(e=>e.getBoundingClientRect().height>0).length===1');
  await check('reader header remains pinned during long document scroll','(()=>{const e=document.querySelector("[aria-label=\\\"Memory file contents\\\"]");const h=e.closest(".astryx-layout").querySelector(".astryx-layout-header");const y=h.getBoundingClientRect().y;e.scrollTop=900;return e.scrollTop>0&&Math.abs(h.getBoundingClientRect().y-y)<1;})()');
  await evaluate('document.querySelector("input").focus()');await call('Input.insertText',{text:'no-such-file'});
  await wait('document.body.textContent.includes("No memory files match")','filtered empty state');
  await click(button('Clear filter'));await wait('!!document.querySelector("input")&&document.querySelector("input").value===""','clear-filter recovery');
  await click('document.getElementById("changes-tab")');await wait('document.body.textContent.includes("Changed files")','change list');
  await check('daily delta rendered','document.body.textContent.includes("Before")&&document.body.textContent.includes("After")');
  await click(button('One dream'));await wait('document.body.textContent.includes("Dreams")&&document.body.textContent.includes("Before")','dream delta');
  await check('dream list has associated header','!![...document.querySelectorAll("[aria-labelledby]")].find(e=>e.getAttribute("aria-labelledby")?.split(" ").some(id=>document.getElementById(id)?.textContent.includes("Dreams")))');
  await click('document.getElementById("operations-tab")');await wait('document.body.textContent.includes("Maintenance and requested jobs")','operations surface');
  await check('operations excludes file list','!document.body.textContent.includes("Filter memory files")&&document.body.textContent.includes("Search index")');
  await fixture({actionsFail:true});await click(button('Save checkpoint'));await wait('document.body.textContent.includes("Synthetic actions unavailable")','action error');
  await fixture({actionsFail:false});await click(button('Save checkpoint'));await wait('document.body.textContent.includes("snapshot queued")','action recovery');
  await check('each action fetched a CSRF token before posting',csrfBeforeActions(2));
  await fixture({jobsFail:true});await click(button('Refresh operations'));await wait('document.body.textContent.includes("Synthetic jobs unavailable")','job error');
  await fixture({jobsFail:false});await click(button('Retry operations'));await wait('document.body.textContent.includes("Maintenance and requested jobs")&&!document.body.textContent.includes("Synthetic jobs unavailable")','job retry');
  const matrix=[];
  for(const width of [390,768,1024,1440])for(const scheme of ['light','dark']){
   await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false});
   await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme},{name:'prefers-reduced-motion',value:'reduce'}]});
   await navigate();await wait('document.body.textContent.includes("MEMORY.md")','matrix notes');
   await check(width+' '+scheme+' heading and no horizontal overflow','!!document.querySelector("h1")&&document.documentElement.scrollWidth<=innerWidth+1');
   await check(width+' '+scheme+' persistent agent selector','!!document.querySelector("[role=combobox],select")');
   if(width<=1024){await click(button('MEMORY.md'));await wait('document.body.textContent.includes("Synthetic alpha memory")','compact reader');await check(width+' '+scheme+' detail hides list','!document.querySelector("[aria-label=\\\"Memory file list\\\"]")');await click(button('Back to files'));await wait('document.activeElement?.id==="files-heading"','Back focus return');}
   await click('document.getElementById("changes-tab")');await wait('document.body.textContent.includes("Changed files")','matrix changes');
   await check(width+' '+scheme+' changes geometry','document.documentElement.scrollWidth<=innerWidth+1');
   await click('document.getElementById("operations-tab")');await wait('document.body.textContent.includes("Maintenance and requested jobs")','matrix operations');
   await check(width+' '+scheme+' operations geometry','document.documentElement.scrollWidth<=innerWidth+1');
   matrix.push({width,scheme,headingColor:await evaluate('getComputedStyle(document.querySelector("h1")).color')});
  }
  await fixture({notesFail:true,delay:500});await navigate();await wait('document.body.textContent.includes("Loading memory files")','notes pending');await wait('document.body.textContent.includes("Synthetic notes unavailable")','notes error');
  await fixture({notesFail:false,delay:0});await click(button('Retry memory files'));await wait('document.body.textContent.includes("MEMORY.md")','notes retry');
  await fixture({noteFail:true});await click(button('memory/fixture-01-long-document-title-for-layout-verification.md'));await wait('document.body.textContent.includes("Synthetic note unavailable")','reader error');
  await fixture({noteFail:false});await click(button('Retry memory file'));await wait('document.body.textContent.includes("Synthetic alpha memory")','reader retry');
  await fixture({historyFail:true});await click('document.getElementById("changes-tab")');await wait('document.body.textContent.includes("Synthetic history unavailable")','history error');
  await fixture({historyFail:false});await click(button('Retry change history'));await wait('document.body.textContent.includes("Changed files")','history retry');
  await fixture({empty:true});await navigate();await wait('document.body.textContent.includes("No memory files yet")','empty archive');
  await click('document.getElementById("changes-tab")');await wait('document.body.textContent.includes("No curated changes")','empty changes');
  await click('document.getElementById("operations-tab")');await wait('document.body.textContent.includes("No maintenance jobs recorded")','empty operations');
  await fixture({empty:false});await navigate();await wait('document.body.textContent.includes("MEMORY.md")','restore fixture');
  // Status errors hide scoped data without discarding operator context.
  await fixture({emptyAgents:false,personal:false,empty:false});await navigate();
  await wait('document.body.textContent.includes("Synthetic alpha memory")','fresh public scope');
  await click('document.querySelector("[role=combobox]")');
  await wait('Array.from(document.querySelectorAll("[role=option]")).some(e=>e.textContent.trim()==="Beta")','Beta selector option');
  await click('Array.from(document.querySelectorAll("[role=option]")).find(e=>e.textContent.trim()==="Beta")');
  await wait('document.body.textContent.includes("Synthetic beta memory")','second agent loaded');
  await click(button('memory/fixture-01-long-document-title-for-layout-verification.md'));
  await evaluate("document.querySelector('input[placeholder=\"Filter memory files\"]').focus()");await call('Input.insertText',{text:'fixture-01'});
  await fixture({statusFail:true});await wait('document.body.textContent.includes("Could not load service status")','failed status poll',22000);
  await check('status failure hides scoped content and metadata','!document.body.textContent.includes("Synthetic beta memory")&&!document.body.textContent.includes("fixture-01-long-document-title")');
  await fixture({statusFail:false});await click(button('Retry service status'));
  await wait('document.body.textContent.includes("Synthetic beta memory")','same-agent status recovery');
  await check('status recovery restores exact second agent reader and filter',"document.querySelector(\"[role=combobox]\").textContent.includes(\"Beta\")&&document.querySelector('input[placeholder=\"Filter memory files\"]').value===\"fixture-01\"&&Array.from(document.querySelectorAll(\"h2\")).some(e=>e.textContent===\"memory/fixture-01-long-document-title-for-layout-verification.md\")");
  // Scoped queries retain service jobs but never mix another agent's dreams.
  await click(button('Operations'));await wait('document.body.textContent.includes("Synthetic beta dream job failed")','beta operations history');
  await check('Beta Operations includes only Beta dreams and global service jobs','!document.body.textContent.includes("Synthetic alpha dream job")&&document.body.textContent.includes("Synthetic global snapshot job")&&document.body.textContent.includes("Synthetic global reindex job")');
  await click('document.querySelector("[role=combobox]")');
  await wait('Array.from(document.querySelectorAll("[role=option]")).some(e=>e.textContent.trim()==="Alpha")','Alpha selector option');
  await click('Array.from(document.querySelectorAll("[role=option]")).find(e=>e.textContent.trim()==="Alpha")');
  await wait('document.body.textContent.includes("Synthetic alpha dream job")','alpha operations history');
  await check('Alpha Operations excludes Beta dreams and retains global service jobs','!document.body.textContent.includes("Synthetic beta dream job failed")&&document.body.textContent.includes("Synthetic global snapshot job")&&document.body.textContent.includes("Synthetic global reindex job")');
  await fixture({emptyAgents:true,personal:false,empty:false});await navigate();await wait('document.body.textContent.includes("Choose an agent")','fresh empty-agent shell');await click(button('Operations'));await wait('document.body.textContent.includes("Maintenance and requested jobs")','empty-agent service operations');
  await check('empty-agent Operations retains service metrics and actions','document.body.textContent.includes("Search index")&&Array.from(document.querySelectorAll("button")).some(e=>e.textContent.trim()==="Rebuild search index"&&!e.disabled)&&Array.from(document.querySelectorAll("button")).some(e=>e.textContent.trim()==="Save checkpoint"&&!e.disabled)');
  await click(button('Rebuild search index'));await wait('document.body.textContent.includes("reindex queued")','agent-less reindex feedback');await click(button('Save checkpoint'));await wait('document.body.textContent.includes("snapshot queued")','agent-less snapshot feedback');
  await check('agent-less actions fetched a CSRF token before posting',csrfBeforeActions(2));
  await check('empty-agent Operations reads global job history','performance.getEntriesByType("resource").some(e=>e.name.endsWith("/ui/api/jobs"))&&document.body.textContent.includes("reindex")');
  await fixture({emptyAgents:false,personal:true,empty:false,noteFail:false});await navigate();await wait('document.body.textContent.includes("Synthetic carlos memory")','synthetic personal reader');
  await fixture({noteFail:true});await click(button('memory/fixture-01-long-document-title-for-layout-verification.md'));await wait('document.body.textContent.includes("Memory access unavailable")','personal fail-closed state');
  await check('personal failure removes content and filename metadata','!document.body.textContent.includes("Synthetic carlos memory")&&!document.body.textContent.includes("fixture-01-long-document-title")');
  await fixture({noteFail:false});await click(button('Refresh access'));await wait('document.body.textContent.includes("Synthetic carlos memory")','explicit personal access recovery');
  await fixture({personal:false});await navigate();await wait('document.body.textContent.includes("Synthetic alpha memory")','restore public synthetic scope');
  await check('no uncaught browser exceptions',JSON.stringify(events.length===0));
  console.log(JSON.stringify({matrix,uncaught:events},null,2));
  if(process.env.RESULTS_PATH)await writeFile(process.env.RESULTS_PATH,JSON.stringify({desktop,matrix,uncaught:events},null,2));
 }
}finally{ws.close();}
