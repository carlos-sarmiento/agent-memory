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
copy('src/memory-host-sdk/event-store.ts','packages/memory-core/src/upstream/host/event-store.ts',[
 ['../agents/workspace-state-identity.js','../../dreaming/event-journal.js'],
 ['../plugin-state/plugin-state-store.js','../../dreaming/event-journal.js'],
]);
copy('src/memory-host-sdk/events.ts','packages/memory-core/src/upstream/host/events-api.ts',[]);
copy('src/plugin-sdk/memory-host-events.test.ts','packages/memory-core/src/upstream/host/event-journal.test.ts',[
 ['../memory-host-sdk/event-store.js','../../../tests/event-journal-harness.js'],
 ['../plugin-state/plugin-state-store.js','../../../tests/event-journal-harness.js'],
 ['./memory-host-events.js','../../../tests/event-journal-harness.js'],
 ['./test-helpers.js','../../../tests/event-journal-harness.js'],
],node=>{
 if(ts.isImportDeclaration(node))return !node.moduleSpecifier.getText().includes('persistent-dedupe');
 if(ts.isFunctionDeclaration(node))return false;
 if(ts.isVariableStatement(node))return node.getText().includes('createTempDir');
 return ts.isExpressionStatement(node)&&(node.getText().startsWith('afterEach(')||node.getText().startsWith('describe("memory host event journal helpers"'));
});
writeFileSync('vendor-manifest.json',JSON.stringify(manifest,null,2)+'\n');
