import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
const source=resolve(process.argv[2]??'/home/user/src/openclaw');
const manifest=JSON.parse(readFileSync('vendor-manifest.json','utf8'));
if(execFileSync('git',['rev-parse','HEAD'],{cwd:source,encoding:'utf8'}).trim()!==manifest.revision)throw new Error('Upstream revision mismatch');
const root='packages/memory-core/src/upstream';const core='extensions/memory-core/src/';
const hash=text=>createHash('sha256').update(text).digest('hex');
function copy(from,to,replacements=[],select){
 const original=readFileSync(resolve(source,from),'utf8');let text=original;
 if(select){const ast=ts.createSourceFile(from,text,ts.ScriptTarget.Latest,true);text=ast.statements.filter(node=>select(node,ast)).map(node=>node.getText(ast)).join('\n\n')+'\n';}
 for(const[a,b]of replacements)text=text.replaceAll(a,b);
 mkdirSync(dirname(to),{recursive:true});writeFileSync(to,text);manifest.files=manifest.files.filter(record=>record.destination!==to);
 manifest.files.push({source:from,destination:to,source_sha256:hash(original),port_sha256:hash(text),changes:replacements.map(([from,to])=>({from,to})),...(select?{extraction:'TypeScript AST; selected host-independent declarations'}:{})});
}
const replacements=[
 ['openclaw/plugin-sdk/string-coerce-runtime','./host/string-coerce.js'],
 ['openclaw/plugin-sdk/text-utility-runtime','./host/text-utility.js'],
 ['openclaw/plugin-sdk/number-runtime','./normalization/number-coercion.js'],
 ['openclaw/plugin-sdk/memory-core-host-runtime-files','./host/types.js'],
 ['openclaw/plugin-sdk/memory-core-host-status','./host/dreaming-config.js'],
 ['openclaw/plugin-sdk/memory-core-host-engine-curated','./host/curated-annotations.js'],
 ['openclaw/plugin-sdk/expect-runtime','./normalization/expect.js'],
 ['import("./dreaming-narrative.js").DreamingCompletion','import("./host/dreaming-completion.js").DreamingCompletion'],
];
for(const name of ['concept-vocabulary','time','memory-budget','short-term-promotion-types','short-term-promotion-utils','short-term-promotion-store','short-term-promotion-metadata','dreaming-consolidation-candidates']){
 copy(core+name+'.ts',`${root}/${name}.ts`,replacements);
 if(existsSync(resolve(source,core+name+'.test.ts')))copy(core+name+'.test.ts',`${root}/${name}.test.ts`,replacements);
}
copy(core+'short-term-promotion.ts',`${root}/short-term-promotion.ts`,replacements,node=>!ts.isExportDeclaration(node)||node.moduleSpecifier?.getText().includes('short-term-promotion-types'));
copy(core+'dreaming-state.ts',`${root}/host/dreaming-namespaces.ts`,[],node=>ts.isVariableStatement(node)&&node.modifiers?.some(mod=>mod.kind===ts.SyntaxKind.ExportKeyword));
for(const name of ['number-coercion','boolean-coercion'])copy(`packages/normalization-core/src/${name}.ts`,`${root}/normalization/${name}.ts`);
copy('src/shared/regexp.ts',`${root}/normalization/regexp.ts`);
copy('src/memory-host-sdk/dreaming.ts',`${root}/host/dreaming-config.ts`,[
 ['@openclaw/normalization-core/','../normalization/'],
 ['from "../normalization/boolean-coercion"','from "../normalization/boolean-coercion.js"'],
 ['from "../normalization/number-coercion"','from "../normalization/number-coercion.js"'],
 ['from "../normalization/record-coerce"','from "../normalization/record-coerce.js"'],
 ['from "../normalization/string-coerce"','from "../normalization/string-coerce.js"'],
 ['OpenClawConfig','DreamingHostConfig'],
],node=>!(ts.isImportDeclaration(node)&&!node.moduleSpecifier.getText().includes('@openclaw/normalization-core'))&&!(ts.isFunctionDeclaration(node)&&node.name?.text==='resolveMemoryDreamingWorkspaces'));
// Structural type is the sole consumed service configuration member.
const configPath=`${root}/host/dreaming-config.ts`;let config=readFileSync(configPath,'utf8');config+='\ntype DreamingHostConfig = { agents?: { defaults?: { userTimezone?: string } } };\n';writeFileSync(configPath,config);manifest.files.find(record=>record.destination===configPath).port_sha256=hash(config);
writeFileSync(`${root}/host/text-utility.ts`,'export * from "../normalization/utf16-slice.js";\nexport * from "../normalization/regexp.js";\n');
writeFileSync(`${root}/dreaming-state.ts`,'export * from "./host/dreaming-namespaces.js";\nexport * from "../dreaming/state.js";\n');
copy('src/plugins/runtime/types.ts',`${root}/host/dreaming-completion.ts`,[],node=>ts.isTypeAliasDeclaration(node)&&node.name.text==='SubagentCompleteParams');
const completionPath=`${root}/host/dreaming-completion.ts`;let completion=readFileSync(completionPath,'utf8')+'\nexport type DreamingCompletion = { complete(params: SubagentCompleteParams): Promise<{ text: string }> };\n';writeFileSync(completionPath,completion);manifest.files.find(record=>record.destination===completionPath).port_sha256=hash(completion);
copy(core+'short-term-promotion-scoring.test.ts',`${root}/short-term-promotion-scoring.test.ts`,[...replacements,['./test-helpers.js','../../tests/dreaming-harness.js']]);
writeFileSync('vendor-manifest.json',JSON.stringify(manifest,null,2)+'\n');
