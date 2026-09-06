import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';
const source=resolve(process.argv[2]??'/home/user/src/openclaw');
const manifest=JSON.parse(readFileSync('vendor-manifest.json','utf8'));
if(execFileSync('git',['rev-parse','HEAD'],{cwd:source,encoding:'utf8'}).trim()!==manifest.revision)throw Error('Upstream revision mismatch');
const hash=text=>createHash('sha256').update(text).digest('hex');
function copy(from,to,replacements,select){
 const original=readFileSync(resolve(source,from),'utf8');let text=original;
 if(select){const ast=ts.createSourceFile(from,text,ts.ScriptTarget.Latest,true);text=ast.statements.filter(select).map(node=>node.getText(ast)).join('\n\n')+'\n';}
 for(const[a,b]of replacements)text=text.replaceAll(a,b);
 writeFileSync(to,text);manifest.files=manifest.files.filter(record=>record.destination!==to);
 manifest.files.push({source:from,destination:to,source_sha256:hash(original),port_sha256:hash(text),changes:replacements.map(([from,to])=>({from,to})),...(select?{extraction:'Original memory host event journal describe block and its setup; unrelated persistent-dedupe suites excluded'}:{})});
}
copy('extensions/memory-core/src/rem-harness.ts','packages/memory-core/src/upstream/rem-harness.ts',[
 ['import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";', 'import type { DreamingHostConfig as OpenClawConfig } from "./host/dreaming-config.js";'],
 ['openclaw/plugin-sdk/memory-core-host-status','./host/dreaming-config.js'],
]);
copy('extensions/memory-core/src/rem-evidence.ts','packages/memory-core/src/upstream/rem-evidence.ts',[
 ['openclaw/plugin-sdk/string-coerce-runtime','./host/string-coerce.js'],
]);
copy('extensions/memory-core/src/rem-evidence.test.ts','packages/memory-core/src/upstream/rem-evidence.test.ts',[
 ['./test-helpers.js','../../tests/dreaming-harness.js'],
]);
writeFileSync('vendor-manifest.json',JSON.stringify(manifest,null,2)+'\n');
