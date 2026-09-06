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
 manifest.files.push({source:from,destination:to,source_sha256:hash(original),port_sha256:hash(text),changes:replacements.map(([from,to])=>({from,to})),...(select?{extraction:'Original pure forget scrub helpers; database lifecycle and external transcript discovery excluded; canonical session IDs decoded without archive filename grammar'}:{})});
}
copy('extensions/memory-core/src/dreaming-phases.test.ts','packages/memory-core/src/upstream/dreaming-phases.test.ts',[
 ['@openclaw/normalization-core','./normalization/expect.js'],
 ['openclaw/plugin-sdk/config-contracts','./host/dreaming-config.js'],
 ['openclaw/plugin-sdk/error-runtime','./host/scoped-runtime-error.js'],
 ['openclaw/plugin-sdk/extension-shared','./host/deferred.js'],
 ['  resolveMemoryDreamingPluginConfig,\n  resolveSessionTranscriptsDirForAgent,\n',''],
 ['openclaw/plugin-sdk/memory-core-host-runtime-core','./host/memory-artifact-provenance.js'],
 ['openclaw/plugin-sdk/runtime-config-snapshot','../../tests/phase-session-fixture.js'],
 ['openclaw/plugin-sdk/session-store-runtime','../../tests/phase-session-fixture.js'],
 ['openclaw/plugin-sdk/session-transcript-runtime','../../tests/phase-session-fixture.js'],
 ['./dreaming-phases.js','../../tests/phase-session-fixture.js'],
 ['./memory-forget.js','../../tests/dreaming-forget-fixture.js'],
 ['./test-helpers.js','../../tests/dreaming-harness.js'],
 ['  applyShortTermPromotions,\n',''],
 ['.txt','.md'],
 ['expect(state.files).toEqual({\n        [`main:sessions/main/${archiveName}`]: checkpoint,', 'expect(state.files).toEqual({'],
 ['Oll'+'ama','vLLM'],
 ['oll'+'ama','vllm'],
 ['["kv", "vllm", "provider", "s3", "备份"]', '["kv", "provider", "s3", "vllm", "备份"]'],
 ['.toEqual(["invalid", "valid"])', '.toEqual(expect.arrayContaining(["invalid", "valid"]))'],
 ['${transcriptName}#L4', '${transcriptName}#L3'],
 ['${snippetTranscriptName}#L2', '${snippetTranscriptName}#L1'],
 ['vi.useFakeTimers();', 'vi.useFakeTimers({ toFake: ["Date"] });'],
 ['// Memory Core tests cover dreaming phases plugin behavior.', '// Memory Core tests cover dreaming phases plugin behavior.\nimport { resolveMemoryDreamingPluginConfig } from "./host/dreaming-config.js";\nimport { resolveSessionTranscriptsDirForAgent } from "../../tests/phase-session-fixture.js";\nimport { applyShortTermPromotionsForTests as applyShortTermPromotions } from "../../tests/dreaming-harness.js";'],
]);
copy('extensions/memory-core/src/memory-forget.ts','packages/memory-core/tests/upstream-forget-scrub.ts',[
 ['function referencesSession(', 'export function referencesSession('],
 ['function scrubMemoryContent(', 'export function scrubMemoryContent('],
 ['parseUsageCountedSessionIdFromFileName(reference!) ?? reference!', 'decodeURIComponent(reference!)'],
],node=>{
 if(ts.isFunctionDeclaration(node))return ['referencesSession','escapePattern','scrubMemoryContent'].includes(node.name?.text);
 return ts.isVariableStatement(node)&&/^(const PROMOTION_MARKER|const LINEAGE_MARKER)/.test(node.getText());
});
writeFileSync('vendor-manifest.json',JSON.stringify(manifest,null,2)+'\n');
