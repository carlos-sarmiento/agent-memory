#!/usr/bin/env python3
"""Exercise the shipped service as an unrelated non-root UID and GID."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time

image = os.environ.get('IMAGE', 'shared-memory:validation')
name = 'memory-validation-' + secrets.token_hex(6)
uid = int(os.environ.get('MEMORY_TEST_UID', 20001 + secrets.randbelow(20000) * 2))
gid = int(os.environ.get('MEMORY_TEST_GID', 60001 + secrets.randbelow(20000) * 2))
if uid <= 0 or gid <= 0:
    raise ValueError('Container validation requires a non-root UID and non-zero GID')
volumes = [name + '-data', name + '-cache']

def docker(*args, **kwargs):
    result = subprocess.run(['docker', *args], text=True, capture_output=True, **kwargs)
    if result.returncode:
        raise RuntimeError(f'Docker {args[0]} failed: {result.stdout}{result.stderr}')
    return (result.stdout + (result.stderr if args[0] == 'logs' else '')).strip()

with tempfile.TemporaryDirectory(prefix='memory-container-') as directory:
    config = Path(directory) / 'config'
    config.mkdir(mode=0o755)
    config.chmod(0o755)  # Do not let the caller's umask hide the mounted directory.
    for filename in ['agent-token', 'admin-token']:
        target = config / filename
        target.write_text(secrets.token_hex(32))
        target.chmod(0o444)
    (config / 'memory.yaml').write_text('''repository_root: /var/lib/memory/repository
cache_root: /var/cache/memory/projection
mcp:
  enabled: true
agents:
  validation:
    token_file: /config/agent-token
admin:
  token_file: /config/admin-token
dreaming:
  enabled: false
git:
  push: false
''')
    (config / 'memory.yaml').chmod(0o444)
    try:
        for volume in volumes:
            docker('volume', 'create', volume)
        docker('run', '--detach', '--name', name, '--read-only', '--user', f'{uid}:{gid}',
               '--health-interval', '1s', '--health-start-period', '1s',
               '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777',
               '--mount', f'type=bind,source={config},target=/config,readonly',
               '--mount', f'type=volume,source={volumes[0]},target=/var/lib/memory',
               '--mount', f'type=volume,source={volumes[1]},target=/var/cache/memory', image)
        def ready():
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                result = subprocess.run(['docker', 'exec', name, 'node', '-e', "fetch('http://127.0.0.1:8080/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"], capture_output=True)
                if result.returncode == 0 and docker('inspect', '--format', '{{.State.Health.Status}}', name) == 'healthy':
                    return
                if docker('inspect', '--format', '{{.State.Running}}', name) != 'true':
                    raise RuntimeError('Container exited: ' + docker('logs', name))
                time.sleep(0.25)
            raise RuntimeError('Container did not become ready: ' + docker('logs', name))
        ready()
        script = r'''
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const token=await readFile('/config/agent-token','utf8');
const admin=await readFile('/config/admin-token','utf8');
async function call(path,body,operator=false){
 const response=await fetch(`http://127.0.0.1:${operator?8081:8080}${path}`,{method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${operator?admin:token}`,'content-type':'application/json','accept':'application/json, text/event-stream','idempotency-key':'container-write'},body:body===undefined?undefined:JSON.stringify(body)});
 assert(response.ok,`${path}: HTTP ${response.status}`);return response.json();
}
assert.equal(process.getuid(),EXPECTED_UID);assert.equal(process.getgid(),EXPECTED_GID);
const write=await call('/v1/write',{operation:'create',content:'Container orchard evidence.'});
const search=await call('/v1/search',{query:'orchard',min_score:0});
assert(search.matches.some(hit=>hit.path===write.path));
const mcp=new Client({name:'container-validation',version:'1.0.0'});
try {
 await mcp.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8080/mcp'),{requestInit:{headers:{authorization:`Bearer ${token}`}}}));
 const listedSkill=await call('/mcp',{jsonrpc:'2.0',id:11,method:'skills/list',params:{}});
 assert.equal(listedSkill.result.skills[0].uri,'skill://agent-memory/SKILL.md');
 const readSkill=await call('/mcp',{jsonrpc:'2.0',id:12,method:'resources/read',params:{uri:listedSkill.result.skills[0].uri}});
 assert(readSkill.result.contents[0].text.includes('memory.access'));
 const tools=await mcp.listTools();assert(tools.tools.some(tool=>tool.name==='memory_write'));
 const saved=await mcp.callTool({name:'memory_write',arguments:{operation:'create',content:'MCP container orchard memory.',request_id:'container-mcp-write'}});
 assert(!saved.isError);assert.equal(saved.structuredContent.agent_id,'validation');
 const found=await mcp.callTool({name:'memory_search',arguments:{query:'orchard',min_score:0}});
 assert(!found.isError);assert(found.structuredContent.matches.some(hit=>hit.path===saved.structuredContent.path));
 assert((await call('/v1/get',{path:saved.structuredContent.path})).text.includes('MCP container orchard'));
} finally {await mcp.close();}
const job=await call('/admin/snapshot',{},true);
for(let i=0;i<100;i++){
 const result=await call(`/admin/jobs/${job.job_id}`,undefined,true);
 if(result.state==='succeeded')break;
 assert.notEqual(result.state,'failed');assert(i<99,'Snapshot did not settle');
 await new Promise(resolve=>setTimeout(resolve,100));
}
assert((await readFile(`/var/lib/memory/repository/agents/validation/${write.path}`,'utf8')).includes('Container orchard evidence.'));
const {MarkdownStore,NoteRepository,SearchIndex}=await import('@oripoto/memory-core');
const nativeRoot=await mkdtemp('/tmp/memory-native-');
const nativeStore=await MarkdownStore.open(nativeRoot+'/repo');
const nativeNotes=new NoteRepository(nativeStore);
let nativeIndex;
try {
 await nativeNotes.write('native',{operation:'create',content:'Native hybrid orchard verification.'},'native-note');
 nativeIndex=await SearchIndex.open(nativeNotes,['native'],nativeRoot+'/cache',{identity:'container-native',async embed(texts){return texts.map(()=>Array(4096).fill(1));}});
 const result=await nativeIndex.search('native',{query:'orchard',min_score:0});
 assert.equal(result.mode,'hybrid');assert.equal(result.matches.length,1);
} finally {await nativeIndex?.close();await nativeStore.close();await rm(nativeRoot,{recursive:true,force:true});}
console.log(JSON.stringify({uid:process.getuid(),gid:process.getgid(),write:true,search:true,mcp:true,snapshot:true,native_hybrid:true}));
'''.replace('EXPECTED_UID', str(uid)).replace('EXPECTED_GID', str(gid))
        print(docker('exec', '-i', name, 'node', input=script))
        docker('stop', '--time', '15', name)
        docker('start', name)
        ready()
        replay = "import {readFile} from 'node:fs/promises';const token=await readFile('/config/agent-token','utf8');const r=await fetch('http://127.0.0.1:8080/v1/search',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':'container-restart'},body:JSON.stringify({query:'orchard',min_score:0})});if(!r.ok||!(await r.json()).matches.length)throw Error('Restart lost memory');console.log('restart: passed');"
        print(docker('exec', '-i', name, 'node', '--input-type=module', input=replay))
        logs = docker('logs', name)
        if any(marker in logs.lower() for marker in ['permission denied', 'eacces', 'read-only file system']):
            raise RuntimeError('Container logged a filesystem permission failure')
        print(json.dumps({'image': image, 'arbitrary_uid_gid': 'passed', 'read_only_root': True, 'restart': 'passed'}))
    finally:
        subprocess.run(['docker', 'rm', '--force', name], capture_output=True)
        for volume in volumes:
            subprocess.run(['docker', 'volume', 'rm', volume], capture_output=True)
