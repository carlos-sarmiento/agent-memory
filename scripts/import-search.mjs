import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const source = resolve(process.argv[2] ?? '/home/user/src/openclaw');
const revision = '7e46e5a923d4500eab540c152163c09d9980b432';
if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim() !== revision) throw new Error('Upstream revision mismatch');
const root = 'packages/memory-core/src/upstream';
const hash = text => createHash('sha256').update(text).digest('hex');
const records = [];
function copy(from, to, replacements = []) {
  const original = readFileSync(resolve(source, from), 'utf8');
  let text = original;
  for (const [a, b] of replacements) text = text.replaceAll(a, b);
  mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, text);
  records.push({ source: from, destination: to, source_sha256: hash(original), port_sha256: hash(text), changes: replacements.map(([a, b]) => ({ from: a, to: b })) });
}
const core = 'extensions/memory-core/src/memory/';
for (const name of ['hybrid', 'mmr', 'temporal-decay', 'importance', 'project-ranking', 'tokenize']) {
  for (const suffix of ['.ts', '.test.ts']) {
    if (!existsSync(resolve(source, core + name + suffix))) continue;
    copy(core + name + suffix, `${root}/memory/${name}${suffix}`, [
      ['openclaw/plugin-sdk/memory-core-host-engine-storage', '../host/storage-types.js'],
      ['openclaw/plugin-sdk/string-coerce-runtime', '../host/string-coerce.js'],
      ['../test-helpers.js', '../../../tests/upstream-harness.js'],
      ...(name === 'hybrid' && suffix === '.ts' ? [
        ['export type HybridSearchResult<TSource extends HybridSource = HybridSource> = {', 'export type HybridSearchResult<TSource extends HybridSource = HybridSource> = {\n  id?: string;'],
        ['  vectorWeight: number;', '  preserveChunkIdentity?: boolean;\n  vectorWeight: number;'],
        ['    const result = {\n      path: entry.path,', '    const result = {\n      ...(params.preserveChunkIdentity ? { id: entry.id } : {}),\n      path: entry.path,'],
        ['"source" | "path" | "startLine" | "endLine"', '"source" | "path" | "startLine" | "endLine" | "id"'],
        ['function hybridResultRangeKey(entry: HybridResultRange): string {', 'function hybridResultRangeKey(entry: HybridResultRange, preserveChunkIdentity = false): string {'],
        ['  return `${entry.source}:${entry.path}:${entry.startLine}:${entry.endLine}`;', '  return (preserveChunkIdentity ? entry.id : undefined) ?? `${entry.source}:${entry.path}:${entry.startLine}:${entry.endLine}`;'],
        ['  maxResults: number;', '  preserveChunkIdentity?: boolean;\n  maxResults: number;'],
        ['hybridResultRangeKey(entry)', 'hybridResultRangeKey(entry, params.preserveChunkIdentity)'],
      ] : []),
    ]);
  }
}
for (const file of ['string-coerce', 'string-normalization', 'record-coerce']) copy(`packages/normalization-core/src/${file}.ts`, `${root}/normalization/${file}.ts`);
copy('packages/memory-host-sdk/src/host/curated-annotations.ts', `${root}/host/curated-annotations.ts`);
copy('packages/memory-host-sdk/src/host/types.ts', `${root}/host/types.ts`, [['@openclaw/normalization-core/record-coerce', '../normalization/record-coerce.js']]);
copy('LICENSE', 'LICENSE.openclaw');
copy('LICENSE', 'packages/memory-core/LICENSE');
writeFileSync(`${root}/host/storage-types.ts`, 'export * from "./types.js";\nexport * from "./curated-annotations.js";\n');
writeFileSync(`${root}/host/string-coerce.ts`, 'export * from "../normalization/string-coerce.js";\nexport * from "../normalization/string-normalization.js";\nexport * from "../normalization/record-coerce.js";\n');
const previous = existsSync('vendor-manifest.json') ? JSON.parse(readFileSync('vendor-manifest.json', 'utf8')) : undefined;
if (previous && previous.revision !== revision) throw new Error('Existing manifest revision mismatch');
const destinations = new Set(records.map(record => record.destination));
records.push(...(previous?.files ?? []).filter(record => !destinations.has(record.destination)));
writeFileSync('vendor-manifest.json', JSON.stringify({ upstream: 'https://github.com/openclaw/openclaw', revision, files: records }, null, 2) + '\n');
console.log(`Ported ${records.length} source/test/license files`);
