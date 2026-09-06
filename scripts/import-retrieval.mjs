import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const source = resolve(process.argv[2] ?? '/home/user/src/openclaw');
const manifest = JSON.parse(readFileSync('vendor-manifest.json', 'utf8'));
if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim() !== manifest.revision) throw new Error('Upstream revision mismatch');
const root = 'packages/memory-core/src/upstream';
const hash = value => createHash('sha256').update(value).digest('hex');
function copy(from, to, replacements = []) {
 const original = readFileSync(resolve(source, from), 'utf8'); let text = original;
 for (const [a, b] of replacements) { if (!text.includes(a)) throw new Error(`Missing replacement in ${from}: ${a}`); text = text.replaceAll(a, b); }
 mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, text);
 manifest.files = manifest.files.filter(record => record.destination !== to);
 manifest.files.push({ source: from, destination: to, source_sha256: hash(original), port_sha256: hash(text), changes: replacements.map(([from,to]) => ({from,to})) });
}
const core = 'extensions/memory-core/src/memory/';
const replacements = [
 ['openclaw/plugin-sdk/memory-core-host-engine-foundation', '../normalization/utf16-slice.js'],
 ['openclaw/plugin-sdk/memory-core-host-engine-storage', '../host/retrieval-storage.js'],
 ['openclaw/plugin-sdk/string-coerce-runtime', '../host/string-coerce.js'],
 ['type SearchSource = MemorySource;', 'type SearchSource = string;'],
];
copy(core + 'manager-search.ts', `${root}/memory/manager-search.ts`, replacements);
copy(core + 'manager-search-knn.ts', `${root}/memory/manager-search-knn.ts`, replacements.slice(0,2));
for (const name of ['vector-blob', 'search-deadline']) copy(core + `${name}.ts`, `${root}/memory/${name}.ts`);
for (const suffix of ['.ts', '.test.ts']) copy('packages/memory-host-sdk/src/host/query-expansion' + suffix, `${root}/host/query-expansion${suffix}`, suffix === '.ts' ? [['@openclaw/normalization-core/string-coerce', '../normalization/string-coerce.js']] : []);
writeFileSync(`${root}/host/retrieval-storage.ts`, 'export * from "./types.js";\nexport { parseEmbedding, cosineSimilarity } from "./chunking.js";\n');
copy('packages/memory-host-sdk/src/host/memory-schema-fts.ts', `${root}/host/memory-schema-fts.ts`);
copy(core + 'manager-search.test.ts', `${root}/memory/manager-search.test.ts`, [
 ['@openclaw/normalization-core', '../normalization/expect.js'],
 ['openclaw/plugin-sdk/memory-core-host-engine-storage', '../../../tests/retrieval-harness.js'],
]);
writeFileSync('vendor-manifest.json', JSON.stringify(manifest, null, 2) + '\n');
// Extract retrieval/ranking methods, excluding provider lifecycle and automatic
// recall discovery. Their host operations are explicit in RetrievalHost.
const ts = await import('typescript');
const keywordSource = core + 'manager-keyword-retrieval.ts';
const original = readFileSync(resolve(source, keywordSource), 'utf8');
const ast = ts.createSourceFile(keywordSource, original, ts.ScriptTarget.Latest, true);
const selected = new Set(['selectScoredResults','rankKeywordOnlyResults','finalizeKeywordOnlyResults','searchKeyword','searchKeywordWithFallback','resolveKeywordFallbackTerms','mergeKeywordSearchHits','limitKeywordSearchHits']);
const names = new Set(['KeywordSearchHit','keywordHitHasBody','compareKeywordSearchHits','SNIPPET_MAX_CHARS','KEYWORD_FALLBACK_SEARCH_TERM_LIMIT','EXACT_PATH_CANDIDATE_LIMIT']);
const declarations = []; const methods = [];
for (const node of ast.statements) {
 if (ts.isClassDeclaration(node)) { for (const method of node.members) if (method.name && selected.has(method.name.getText(ast))) methods.push(method.getText(ast)); }
 else if ((node.name && names.has(node.name.getText(ast))) || (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => names.has(d.name.getText(ast))))) declarations.push(node.getText(ast));
}
const header = `import type { DatabaseSync } from 'node:sqlite';
import type { MemorySearchResult as UpstreamMemorySearchResult } from '../host/types.js';
type MemorySearchResult = Omit<UpstreamMemorySearchResult, 'source'> & { source: string };
import { extractKeywords } from '../host/query-expansion.js';
import { bm25RankToScore, buildFtsQuery, scoreExactPathTieForTemporalDecay } from './hybrid.js';
import { applyImportanceMultiplier } from './importance.js';
import { resolveExactPathSpecificity, searchKeyword, searchPathKeyword, type ExactPathSpecificity } from './manager-search.js';
import { applyProjectRanking } from './project-ranking.js';
import { applyTemporalDecayToHybridResults } from './temporal-decay.js';
import { RetrievalHost } from '../../search/retrieval-host.js';
type MemorySource = string;
const FTS_TABLE = 'memory_index_chunks_fts';
const PATH_FTS_TABLE = 'memory_index_paths_fts';
const log = { warn: (message: string) => { throw new Error(message); } };
const formatErrorMessage = (error: unknown) => String(error);
`;
let body = header + declarations.join('\n\n') + '\nexport class MemoryKeywordRetrieval extends RetrievalHost {\n' + methods.join('\n\n') + '\n}\n';
const changes = [
 ['protected async finalizeKeywordOnlyResults', 'async finalizeKeywordOnlyResults'],
 ['protected async searchKeywordWithFallback', 'async searchKeywordWithFallback'],
 ['.catch(() => [])', ''],
];
for (const [a,b] of changes) body = body.replaceAll(a,b);
const destination = `${root}/memory/manager-keyword-retrieval.ts`;
writeFileSync(destination, body);
manifest.files = manifest.files.filter(record => record.destination !== destination);
manifest.files.push({ source: keywordSource, destination, source_sha256: hash(original), port_sha256: hash(body), symbols: [...names, ...selected], changes: [{ boundary: 'Provider lifecycle replaced with explicit scoped SQLite host. Preserve IDs in host output. Query failure propagates instead of falsely reporting no matches.' }, ...changes.map(([from,to]) => ({from,to}))] });
writeFileSync('vendor-manifest.json', JSON.stringify(manifest, null, 2) + '\n');
