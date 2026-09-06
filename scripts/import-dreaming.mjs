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
 ['await Promise.all([\n    writeMemoryCoreWorkspaceEntries', 'await settleDreamWrites([\n    writeMemoryCoreWorkspaceEntries'],
 ['await Promise.all([\n        writeStore', 'await settleDreamWrites([\n        writeStore'],

 ['openclaw/plugin-sdk/string-coerce-runtime','./host/string-coerce.js'],
 ['openclaw/plugin-sdk/text-utility-runtime','./host/text-utility.js'],
 ['openclaw/plugin-sdk/number-runtime','./normalization/number-coercion.js'],
 ['openclaw/plugin-sdk/memory-core-host-runtime-files','./host/types.js'],
 ['openclaw/plugin-sdk/memory-core-host-status','./host/dreaming-config.js'],
 ['openclaw/plugin-sdk/memory-core-host-engine-curated','./host/curated-annotations.js'],
 ['openclaw/plugin-sdk/expect-runtime','./normalization/expect.js'],
 ['openclaw/plugin-sdk/error-runtime','./host/errors.js'],
 ['openclaw/plugin-sdk/keyed-async-queue','./host/keyed-async-queue.js'],
 ['openclaw/plugin-sdk/plugin-state-runtime','./host/plugin-state-types.js'],
 ['openclaw/plugin-sdk/process-runtime','./host/pid-alive.js'],
 ['openclaw/plugin-sdk/runtime-env','./host/sleep.js'],
 ['openclaw/plugin-sdk/memory-host-markdown','./host/managed-markdown.js'],
 ['openclaw/plugin-sdk/security-runtime','./host/security.js'],
 ['import("./dreaming-narrative.js").DreamingCompletion','import("./host/dreaming-completion.js").DreamingCompletion'],
];
for(const name of ['concept-vocabulary','time','memory-budget','short-term-promotion-types','short-term-promotion-utils','short-term-promotion-store','short-term-promotion-metadata','dreaming-consolidation-candidates']){
 copy(core+name+'.ts',`${root}/${name}.ts`,name==='short-term-promotion-store'?[...replacements,['import { asNullableRecord }','import { settleDreamWrites } from \"../dreaming/settle-writes.js\";\nimport { asNullableRecord }']]:replacements);
 if(existsSync(resolve(source,core+name+'.test.ts')))copy(core+name+'.test.ts',`${root}/${name}.test.ts`,replacements);
}
copy(core+'short-term-promotion.ts',`${root}/short-term-promotion.ts`,replacements);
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
const configPath=`${root}/host/dreaming-config.ts`;let config=readFileSync(configPath,'utf8');config+='\nexport type DreamingHostConfig = { agents?: { defaults?: { userTimezone?: string } } };\n';writeFileSync(configPath,config);manifest.files.find(record=>record.destination===configPath).port_sha256=hash(config);
writeFileSync(`${root}/host/text-utility.ts`,'export * from "../normalization/utf16-slice.js";\nexport * from "../normalization/regexp.js";\n');
writeFileSync(`${root}/dreaming-state.ts`,'export * from "./host/dreaming-namespaces.js";\nexport * from "../dreaming/state.js";\n');
copy('src/plugins/runtime/types.ts',`${root}/host/dreaming-completion.ts`,[],node=>ts.isTypeAliasDeclaration(node)&&node.name.text==='SubagentCompleteParams');
const completionPath=`${root}/host/dreaming-completion.ts`;let completion=readFileSync(completionPath,'utf8')+'\nexport type DreamingCompletion = { complete(params: SubagentCompleteParams): Promise<{ text: string }> };\n';writeFileSync(completionPath,completion);manifest.files.find(record=>record.destination===completionPath).port_sha256=hash(completion);
copy(core+'short-term-promotion-scoring.test.ts',`${root}/short-term-promotion-scoring.test.ts`,[...replacements,['./test-helpers.js','../../tests/dreaming-harness.js']]);

for(const name of ['dreaming-dreams-file','short-term-promotion-memory-write','short-term-promotion-record','dreaming-narrative','dreaming-consolidation','dreaming-consolidation-artifacts'])copy(core+name+'.ts',`${root}/${name}.ts`,[...replacements,['openclaw/plugin-sdk/memory-host-events','./host/events.js'],['openclaw/plugin-sdk/runtime-store','./host/runtime-types.js'],...(name==='dreaming-consolidation'?[
 ['export function applyMemoryConsolidationPlan(', 'function applyMemoryConsolidationPlanImpl('],
 ['function applyMemoryConsolidationPlanImpl(', 'import { observeConsolidationSources } from "../dreaming/consolidation-sources.js";\nexport function applyMemoryConsolidationPlan(params: Parameters<typeof applyMemoryConsolidationPlanImpl>[0]) { const result = applyMemoryConsolidationPlanImpl(params); if (result) observeConsolidationSources({content: result.content, operations: params.plan.operations}); return result; }\nfunction applyMemoryConsolidationPlanImpl('],
]:[])]);
copy(core+'memory-workspace-lock.ts',`${root}/memory-workspace-lock.ts`,[...replacements,
 ['export async function withMemoryWorkspaceLock<T>(', 'async function withMemoryWorkspaceLockImpl<T>('],
 ['import { AsyncLocalStorage }', 'import { withDreamOriginState } from "../dreaming/origins.js";\nexport async function withMemoryWorkspaceLock<T>(workspace: string, task: () => Promise<T>): Promise<T> { return withMemoryWorkspaceLockImpl(workspace, () => withDreamOriginState(workspace, task)); }\nimport { AsyncLocalStorage }'],
]);
copy(core+'session-ingestion.ts',`${root}/host/session-origin.ts`,[],node=>ts.isTypeAliasDeclaration(node)&&node.name.text==='SessionEntryOrigin');
writeFileSync(`${root}/session-ingestion.ts`,'export type { SessionEntryOrigin } from "./host/session-origin.js";\nexport const SESSION_CORPUS_RELATIVE_DIR = "memory/.dreams/session-corpus";\n');
writeFileSync(`${root}/memory-entry-origins.ts`,'export * from "../dreaming/origins.js";\nexport * from "./host/origin-reservation.js";\n');
copy('src/plugin-sdk/keyed-async-queue.ts',`${root}/host/keyed-async-queue.ts`);
copy('src/shared/pid-alive.ts',`${root}/host/pid-alive.ts`,[['../infra/windows-process-start.ts','./windows-process-start.js']]);
copy('src/infra/windows-process-start.ts',`${root}/host/windows-process-start.ts`);
copy('src/plugin-state/plugin-state-store.types.ts',`${root}/host/plugin-state-types.ts`);
copy('src/utils/sleep.ts',`${root}/host/sleep.ts`,[
 ['@openclaw/normalization-core/number-coercion','../normalization/number-coercion.js'],
 ['import { sleepWithAbort } from "@openclaw/retry";', 'import { setTimeout as sleepWithAbort } from "node:timers/promises";'],
 ['../infra/abort-signal.js','./abort-signal.js'],
 ['sleepWithAbort(delayMs, signal)','sleepWithAbort(delayMs, undefined, { signal })'],
]);
copy('src/infra/abort-signal.ts',`${root}/host/abort-signal.ts`);
copy(core+'short-term-promotion-memory-write.test.ts',`${root}/short-term-promotion-memory-write.test.ts`);
copy('src/shared/deferred.ts',`${root}/host/deferred-core.ts`);
copy('src/plugin-sdk/extension-shared.ts',`${root}/host/deferred.ts`,[['export function createDeferred', 'import { createDeferredCore } from "./deferred-core.js";\nexport function createDeferred']],node=>ts.isFunctionDeclaration(node)&&node.name?.text==='createDeferred');
copy(core+'dreaming-dreams-file.test.ts',`${root}/dreaming-dreams-file.test.ts`,[
 ...replacements,
 ['./test-helpers.js','../../tests/dreaming-harness.js'],
 ['./memory-forget.js','../../tests/dreaming-forget-fixture.js'],
 ['openclaw/plugin-sdk/extension-shared','./host/deferred.js'],
]);
copy('src/plugin-sdk/memory-host-markdown.ts',`${root}/host/managed-markdown.ts`);
copy('src/infra/fs-safe-defaults.ts',`${root}/host/fs-safe-defaults.ts`);
copy('packages/normalization-core/src/error-coercion.ts',`${root}/normalization/error-coercion.ts`);
copy('src/plugin-sdk/error-runtime.ts',`${root}/host/scoped-runtime-error.ts`,[],node=>!ts.isExportDeclaration(node));
writeFileSync(`${root}/host/security.ts`,'import "./fs-safe-defaults.js";\nexport { replaceFileAtomic } from "@openclaw/fs-safe/atomic";\nexport { readRegularFile, appendRegularFile } from "@openclaw/fs-safe/advanced";\n');


copy('src/memory-host-sdk/event-types.ts',`${root}/host/event-types.ts`,[['./dreaming.js','./dreaming-config.js']]);
copy('src/memory-host-sdk/event-store.ts',`${root}/host/event-normalization.ts`,[],node=>{
 if(ts.isImportDeclaration(node))return node.moduleSpecifier.getText().includes('zod')||node.moduleSpecifier.getText().includes('event-types');
 if(ts.isVariableStatement(node))return node.getText().includes('MAX_MEMORY_HOST_EVENT_')||node.getText().includes('Schema');
 return ts.isFunctionDeclaration(node)&&['truncateUtf8','normalizeMemoryHostEventRecordForStorage'].includes(node.name?.text);
});


writeFileSync(`${root}/host/runtime-types.ts`,'import type { DreamingCompletion } from "./dreaming-completion.js";\nexport type PluginRuntime = { subagent: DreamingCompletion };\n');
copy(core+'dreaming-narrative.test.ts',`${root}/dreaming-narrative.test.ts`,[...replacements,
 ['./test-helpers.js','../../tests/dreaming-harness.js'],
 ['./memory-forget.js','../../tests/dreaming-forget-fixture.js'],
 ['openclaw/plugin-sdk/extension-shared','./host/deferred.js'],
]);


copy(core+'memory-entry-origins.ts',`${root}/host/origin-reservation.ts`,[
 ['export function reserveMemoryEntryOrigins', 'import { listMemoryEntryOrigins, recordMemoryEntryOrigins, deleteMemoryEntryOrigins } from "../../dreaming/origins.js";\nexport function reserveMemoryEntryOrigins'],
],node=>ts.isFunctionDeclaration(node)&&node.name?.text==='reserveMemoryEntryOrigins');
copy(core+'dreaming-consolidation-projects.test.ts',`${root}/dreaming-consolidation-projects.test.ts`,[['./test-helpers.js','../../tests/dreaming-harness.js']]);

const artifactSource=readFileSync(resolve(source,'src/memory/memory-artifact-provenance.ts'),'utf8');
const artifactAst=ts.createSourceFile('artifact.ts',artifactSource,ts.ScriptTarget.Latest,true);
let artifactUpdate;
function findArtifactUpdate(node){if(ts.isCallExpression(node)&&node.expression.getText(artifactAst)==='store.update')artifactUpdate=node.arguments[1];ts.forEachChild(node,findArtifactUpdate);}
findArtifactUpdate(artifactAst);
if(!artifactUpdate||!ts.isArrowFunction(artifactUpdate)||!ts.isBlock(artifactUpdate.body))throw new Error('Missing upstream artifact transition');
const transitionStatements=artifactUpdate.body.statements;
const transitionReturn=transitionStatements.at(-1);
if(!ts.isReturnStatement(transitionReturn)||!transitionReturn.expression)throw new Error('Missing artifact transition return');
const artifactDeriver=`export function deriveStoredArtifactProvenance(current: StoredMemoryArtifactProvenance | undefined, address: MemoryArtifactAddress, params: Parameters<typeof recordMemoryArtifactWriteProvenance>[0], reservationId: string): { previous: StoredMemoryArtifactProvenance | undefined; next: StoredMemoryArtifactProvenance } {
 let previous: StoredMemoryArtifactProvenance | undefined;
 ${transitionStatements.slice(0,-1).map(statement=>statement.getText(artifactAst)).join('\n')}
 return { previous, next: ${transitionReturn.expression.getText(artifactAst)} };
}\n`;
copy('src/memory/memory-artifact-provenance.ts',`${root}/host/memory-artifact-provenance.ts`,[
 ['import { realpathSync } from "node:fs";', 'import { normalizeMemoryCoreWorkspaceKey as normalizeWorkspaceKey } from "../../dreaming/state.js";'],
 ['import path from "node:path";', ''],
 ['import { isMissingPathError } from "../infra/errors.js";', ''],
 ['import { createCorePluginStateSyncKeyedStore } from "../plugin-state/plugin-state-store.js";', 'import { createArtifactStore } from "../../dreaming/artifact-store.js";'],
 ['function normalizeStoredProvenance(', 'export function normalizeStoredProvenance('],
 ['function openStore()', artifactDeriver+'\nfunction openStore()'],
 [artifactUpdate.getText(artifactAst), '(current) => { const transition = deriveStoredArtifactProvenance(current, address, params, reservationId); previous = transition.previous; return transition.next; }'],
 ['function openStore()', 'function openStore(workspaceDir: string)'],
 ['createCorePluginStateSyncKeyedStore<StoredMemoryArtifactProvenance>({', 'createArtifactStore<StoredMemoryArtifactProvenance>({ workspaceDir,'],
 ['= openStore();', '= openStore(params.workspaceDir);'],
 ['  store.update(', '  await store.update('],
 ['      rollbackStore.update(', '      await rollbackStore.update('],
 ['    rollbackStore.deleteIf(', '    await rollbackStore.deleteIf('],
 ['  openStore().deleteIf(', '  await openStore(params.workspaceDir).deleteIf('],
 ['normalizeStoredProvenance(openStore().lookup(address.storeKey), address)', 'normalizeStoredProvenance(await openStore(params.workspaceDir).lookup(address.storeKey), address)'],
 ['return openStore()\n    .entries()', 'return (await openStore(params.workspaceDir).entries())'],
],node=>!(ts.isFunctionDeclaration(node)&&node.name?.text==='normalizeWorkspaceKey'));
copy('src/plugin-sdk/file-lock.ts',`${root}/host/file-lock.ts`,[
 ['../infra/fs-safe-defaults.js','./fs-safe-defaults.js'],
 ['@openclaw/normalization-core/record-coerce','../normalization/record-coerce.js'],
 ['../infra/stale-lock-file.js','./stale-lock-file.js'],
 ['../shared/pid-alive.js','./pid-alive.js'],
]);
copy('src/infra/stale-lock-file.ts',`${root}/host/stale-lock-file.ts`,[['../shared/pid-alive.js','./pid-alive.js']]);
copy(core+'short-term-promotion-rehydrate.ts',`${root}/short-term-promotion-rehydrate.ts`,replacements);
copy(core+'short-term-promotion-apply.ts',`${root}/short-term-promotion-apply.ts`,[...replacements,
 ['openclaw/plugin-sdk/file-lock','./host/file-lock.js'],
 ['openclaw/plugin-sdk/memory-core-host-runtime-core','./host/memory-artifact-provenance.js'],
 ['openclaw/plugin-sdk/memory-host-events','./host/events.js'],
 ['import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";', 'import { normalizeMemoryCoreWorkspaceKey } from "../dreaming/state.js";'],
 ['const lockDir = path.join(resolveStateDir(), "locks");', 'normalizeMemoryCoreWorkspaceKey(workspaceDir);\n  const lockDir = path.join(workspaceDir, ".runtime", "locks");'],
]);

const provenanceTests=readFileSync(resolve(source,'src/memory/memory-artifact-provenance.test.ts'),'utf8');
const aliasTest=provenanceTests.slice(provenanceTests.indexOf('  it("uses the same workspace'),provenanceTests.indexOf('  it("keeps the least-trusted'));
copy('src/memory/memory-artifact-provenance.test.ts',`${root}/host/memory-artifact-provenance.test.ts`,[
 ['import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";', ''],
 ['../test-helpers/state-dir-env.js','../../../tests/artifact-harness.js'],
 ['afterEach(() => {\n  resetPluginStateStoreForTests();\n});',''],
 [aliasTest,'// Alias equivalence is replaced by the service unbound/symlink rejection test.\n'],
]);
const consolidationTests=readFileSync(resolve(source,core+'dreaming-consolidation.test.ts'),'utf8');
const storeInjection=consolidationTests.slice(consolidationTests.indexOf('    const env = { ...process.env };'),consolidationTests.indexOf('\n    try {',consolidationTests.indexOf('    const env = { ...process.env };')));
copy(core+'dreaming-consolidation.test.ts',`${root}/dreaming-consolidation.test.ts`,[...replacements,
 ['import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";', 'import * as atomic from "../storage/atomic.js";'],
 ['  configureMemoryCoreDreamingState,\n',''],
 ['  configureMemoryCoreDreamingStateForTests,\n',''],
 ['./test-helpers.js','../../tests/dreaming-harness.js'],
 [storeInjection,`    let injectedConcurrentEdit = false;
    const originalAtomicWrite = atomic.atomicWrite;
    const writeSpy = vi.spyOn(atomic, "atomicWrite").mockImplementation(async (...args) => {
      await originalAtomicWrite(...args);
      if (!injectedConcurrentEdit && args[0].includes("/" + DREAMING_MEMORY_BACKUP_NAMESPACE + "/")) {
        injectedConcurrentEdit = true;
        await fs.writeFile(memoryPath, "# Memory\\n\\n- Concurrent fact.\\n", "utf8");
      }
    });`],
 ['await configureMemoryCoreDreamingStateForTests();','writeSpy.mockRestore();'],
]);

for(const name of ['short-term-promotion-stats','short-term-promotion-artifacts','dreaming-shared','dreaming-events','dreaming-ingestion-state','dreaming-markdown']) {
 copy(core+name+'.ts',`${root}/${name}.ts`,[...replacements,['openclaw/plugin-sdk/memory-host-events','./host/events.js'],...(name==='short-term-promotion-artifacts'?[['import {\n  deriveConceptTags,','import { settleDreamWrites } from \"../dreaming/settle-writes.js\";\nimport {\n  deriveConceptTags,']]:[])]);
 if(existsSync(resolve(source,core+name+'.test.ts')))copy(core+name+'.test.ts',`${root}/${name}.test.ts`,[...replacements,['./test-helpers.js','../../tests/dreaming-harness.js'],['openclaw/plugin-sdk/memory-host-events','./host/events.js']]);
}

const promotionTests=readFileSync(resolve(source,core+'short-term-promotion.test.ts'),'utf8');
const injectionBlocks=[...promotionTests.matchAll(/    const env = \{ \.\.\.process\.env \};\n    configureMemoryCoreDreamingState\([\s\S]*?\n    \}\);/g)].map(match=>match[0]);
copy(core+'short-term-promotion.test.ts',`${root}/short-term-promotion.test.ts`,[...replacements,
 ['@openclaw/normalization-core','./normalization/expect.js'],
 ['openclaw/plugin-sdk/extension-shared','./host/deferred.js'],
 ['openclaw/plugin-sdk/memory-host-events','./host/events.js'],
 ['openclaw/plugin-sdk/memory-core-host-runtime-core','./host/memory-artifact-provenance.js'],
 ['import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";', 'import * as state from "../dreaming/state.js";\nimport * as atomic from "../storage/atomic.js";'],
 ['import { listMemoryArtifactProvenance } from "./host/memory-artifact-provenance.js";', 'import * as artifactProvenance from "./host/memory-artifact-provenance.js";'],
 ['vi.mocked(listMemoryArtifactProvenance)', 'vi.spyOn(artifactProvenance, "listMemoryArtifactProvenance")'],
 ['  let fixtureRoot = "";', '  const aliasReleases: Array<() => void> = [];\n  let fixtureRoot = "";'],
 ['    vi.restoreAllMocks();', '    vi.restoreAllMocks();\n    for (const release of aliasReleases.splice(0)) release();'],
 ['await fs.symlink(workspaceDir, workspaceAlias);', 'await fs.symlink(workspaceDir, workspaceAlias);\n          aliasReleases.push(state.bindDreamWorkspace(workspaceAlias, "main"));'],
 ['  configureMemoryCoreDreamingState,\n',''],
 ['  configureMemoryCoreDreamingStateForTests,\n',''],
 ['  resetMemoryCoreDreamingStateForTests,\n',''],
 ['./test-helpers.js','../../tests/dreaming-harness.js'],
 ['    await configureMemoryCoreDreamingStateForTests();\n',''],
 ['    resetMemoryCoreDreamingStateForTests();\n',''],
 ['    await run(workspaceDir);', '    const release = state.bindDreamWorkspace(workspaceDir, "main");\n    try { await run(workspaceDir); } finally { release(); }'],
 ...injectionBlocks.map(block=>[block,block.includes('phase state unavailable')?`    const originalRead = state.readMemoryCoreWorkspaceEntries;
    const faultSpy = vi.spyOn(state, "readMemoryCoreWorkspaceEntries").mockImplementation(async (params) => {
      if (params.namespace === SHORT_TERM_PHASE_SIGNAL_NAMESPACE) throw new Error("phase state unavailable");
      return originalRead(params);
    });`:`    const originalWrite = atomic.atomicWrite;
    const faultSpy = vi.spyOn(atomic, "atomicWrite").mockImplementation(async (...args) => {
      if (args[0].includes("/" + SHORT_TERM_RECALL_NAMESPACE + "/")) throw new Error("recall write unavailable");
      await originalWrite(...args);
    });`]),
 // The setup call is removed above; each fault finally restores only its spy.
 ['    } finally {\n      }','    } finally {\n      faultSpy.mockRestore();\n    }'],
]);

const sessionHost='packages/memory-host-sdk/src/host/session-files.ts';
copy(sessionHost,`${root}/host/session-types.ts`,[
 ['export type SessionFileEntry', 'import type { MemoryEntryProvenance, MemorySessionKind } from "./types.js";\nexport type SessionFileEntry'],
],node=>ts.isTypeAliasDeclaration(node)&&['SessionFileEntry','SessionFileState','BuildSessionEntryOptions'].includes(node.name.text));
copy('packages/memory-host-sdk/src/host/session-transcript-corpus.ts',`${root}/host/session-corpus-types.ts`,[
 ['type SessionTranscriptCorpusArtifactKind', 'import type { MemorySessionKind } from "./types.js";\ntype SessionTranscriptCorpusArtifactKind'],
],node=>ts.isTypeAliasDeclaration(node)&&['SessionTranscriptCorpusArtifactKind','SessionTranscriptCorpusOptions','SessionTranscriptCorpusEntry'].includes(node.name.text));
copy(sessionHost,`${root}/host/session-render.ts`,[
 ['function normalizeSessionText','export function normalizeSessionText'],
 ['function renderSessionExportLines','export function renderSessionExportLines'],
],node=>(ts.isVariableStatement(node)&&node.getText().includes('const SESSION_EXPORT_CONTENT_WRAP_CHARS'))||(ts.isFunctionDeclaration(node)&&['normalizeSessionText','isHighSurrogate','isLowSurrogate','splitLongSessionLine','renderSessionExportLines'].includes(node.name?.text)));
writeFileSync(`${root}/host/engine-sessions.ts`,'export * from "../../dreaming/session-source.js";\nexport type { SessionTranscriptCorpusEntry } from "./session-corpus-types.js";\n');
copy(core+'session-ingestion.ts',`${root}/session-ingestion.ts`,[...replacements,
 ['openclaw/plugin-sdk/memory-core-host-engine-foundation','./host/text-utility.js'],
 ['openclaw/plugin-sdk/memory-core-host-engine-sessions','./host/engine-sessions.js'],
 ['import { createHash }', 'import { settleDreamWrites } from "../dreaming/settle-writes.js";\nimport { createHash }'],
 ['`${params.day}.txt`', '`${params.day}.md`'],
 ['path.join("sessions", entry.agentId, entry.sessionId)', 'path.join("sessions", entry.agentId, encodeURIComponent(entry.sessionId))'],
]);

copy(core+'dreaming-phases.ts',`${root}/dreaming-phases.ts`,[...replacements,
 ['import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";', 'import type { DreamingHostConfig as OpenClawConfig } from "./host/dreaming-config.js";'],
 ['import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";', ''],
 ['type Logger = Pick<OpenClawPluginApi["logger"], "info" | "warn" | "error">;', 'type Logger = { info(message: string): void; warn(message: string): void; error(message: string): void };'],
 ['openclaw/plugin-sdk/memory-core-host-engine-foundation','./host/text-utility.js'],
 ['openclaw/plugin-sdk/memory-core-host-engine-sessions','./host/engine-sessions.js'],
 ['openclaw/plugin-sdk/memory-core-host-runtime-core','./host/memory-artifact-provenance.js'],
 ['  resolveMemoryDreamingWorkspaces,\n',''],
 ['function isCheckpointSessionTranscriptPath', 'function resolveSessionAgentsForWorkspace(params: { cfg: OpenClawConfig; workspaceDir: string; primaryWorkspaceDir?: string }): string[] { return [normalizeMemoryCoreWorkspaceKey(params.workspaceDir)]; }\n\nfunction isCheckpointSessionTranscriptPath'],
],node=>!(ts.isFunctionDeclaration(node)&&node.name?.text==='resolveSessionAgentsForWorkspace'));

copy(core+'session-ingestion.test.ts',`${root}/session-ingestion.test.ts`,[
 ['openclaw/plugin-sdk/session-store-runtime','../../tests/session-runtime-fixture.js'],
 ['openclaw/plugin-sdk/sqlite-runtime-testing','../../tests/session-runtime-fixture.js'],
 ['const tempDirs: string[] = [];', 'vi.mock("./host/engine-sessions.js", () => import("../../tests/session-runtime-fixture.js"));\nvi.mock("./memory-entry-origins.js", () => ({ listMemorySessionTombstones: () => [] }));\nconst tempDirs: string[] = [];'],
]);

const redactionImports=[
 ['@openclaw/net-policy/redact-sensitive-url','./redact-sensitive-url.js'],
 ['@openclaw/normalization-core/utf16-slice','../normalization/utf16-slice.js'],
 ['@openclaw/normalization-core/string-coerce','../normalization/string-coerce.js'],
 ['@openclaw/normalization-core','../normalization/expect.js'],
 ['../../packages/acp-core/src/structured-auth-redaction.js','./structured-auth-redaction.js'],
 ['../config/types.openclaw.js','./redaction-config.js'],
 ['./config.js','./redaction-config.js'],
 ['../security/config-regex.js','./config-regex.js'],
 ['../infra/map-size.js','./map-size.js'],
 ['../shared/regexp.js','../normalization/regexp.js'],
];
for(const name of ['redact','redact-patterns','redact-bounded','redact-internal','redact-internal-state','secret-redaction-registry'])copy('src/logging/'+name+'.ts',`${root}/host/${name}.ts`,redactionImports);
for(const name of ['config-regex','safe-regex'])copy('src/security/'+name+'.ts',`${root}/host/${name}.ts`,redactionImports);
copy('src/infra/map-size.ts',`${root}/host/map-size.ts`);
copy('packages/net-policy/src/redact-sensitive-url.ts',`${root}/host/redact-sensitive-url.ts`,redactionImports);
copy('packages/acp-core/src/structured-auth-redaction.ts',`${root}/host/structured-auth-redaction.ts`);
copy('src/security/safe-regex.test.ts',`${root}/host/safe-regex.test.ts`,redactionImports);

const controllerSource=readFileSync(resolve(source,core+'dreaming.ts'),'utf8');
const roster=controllerSource.slice(controllerSource.indexOf('  const fallbackWorkspaceDir = normalizeOptionalString(params.workspaceDir);'),controllerSource.indexOf('  if (params.config.limit === 0)'));
copy(core+'dreaming.ts',`${root}/dreaming-controller.ts`,[
 ['async function runShortTermDreamingPromotionIfTriggered','export async function runShortTermDreamingPromotionIfTriggered'],
 ['  cleanedBody: string;', '  cleanedBody: string;\n  nowMs?: number;\n  pluginConfig?: Record<string, unknown>;'],
 ['OpenClawPluginApi["runtime"]["subagent"]','DreamingCompletion'],
 ['Promise<{ handled: true; reason: string } | undefined>', 'Promise<{ handled: true; reason: string; candidates?: number; applied?: number; failed?: number; degraded?: number } | undefined>'],
 [roster,`  if (!params.workspaceDir || !params.agentId) throw new Error("A bound agent workspace is required");
  if (normalizeMemoryCoreWorkspaceKey(params.workspaceDir) !== params.agentId) throw new Error("Dream owner mismatch");
  const workspaces = [{ agentId: params.agentId, agentIds: [params.agentId], workspaceDir: params.workspaceDir }];
`],
 ['const pluginConfig = params.cfg ? resolveMemoryDreamingPluginConfig(params.cfg) : undefined;', 'const pluginConfig = params.pluginConfig;'],
 ['const detachNarratives = params.trigger === "cron";', 'const detachNarratives = false; // All effects must settle before the canonical commit.'],
 ['const sweepNowMs = Date.now();', 'const sweepNowMs = params.nowMs ?? Date.now();'],
 ['    handled: true,\n    reason:', '    handled: true,\n    candidates: totalCandidates, applied: totalApplied, failed: failedWorkspaces, degraded: degradedNarratives,\n    reason:'],
 ['function formatRepairSummary', `import { normalizeMemoryCoreWorkspaceKey } from "../dreaming/state.js";
import { includesSystemEventToken, formatErrorMessage } from "./dreaming-shared.js";
import { appendFailedDreamingEvent } from "./dreaming-events.js";
import { MEMORY_DREAMING_SYSTEM_EVENT_TEXT as DREAMING_SYSTEM_EVENT_TEXT, resolveMemoryDeepDreamingConfig, type DreamingHostConfig as OpenClawConfig } from "./host/dreaming-config.js";
import type { DreamingCompletion } from "./host/dreaming-completion.js";
import type { NarrativePhaseData } from "./dreaming-narrative.js";
type ShortTermPromotionDreamingConfig = ReturnType<typeof resolveMemoryDeepDreamingConfig>;
type Logger = { info(message: string): void; warn(message: string): void; error(message: string): void };
function formatRepairSummary`],
],node=>ts.isFunctionDeclaration(node)&&['formatRepairSummary','runShortTermDreamingPromotionIfTriggered'].includes(node.name?.text));

writeFileSync('vendor-manifest.json',JSON.stringify(manifest,null,2)+'\n');
