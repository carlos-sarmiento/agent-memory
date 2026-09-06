import ts from 'typescript';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const root = resolve(process.argv[2] ?? '/home/user/src/openclaw');
const manifest = JSON.parse(readFileSync('vendor-manifest.json', 'utf8'));
if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() !== manifest.revision) throw new Error('Upstream revision mismatch');
const hash = text => createHash('sha256').update(text).digest('hex');
const prefix = 'packages/memory-core/src/upstream/';
function record(source, destination, content, symbols) {
  mkdirSync(dirname(destination), { recursive: true }); writeFileSync(destination, content);
  manifest.files = manifest.files.filter(row => row.destination !== destination);
  manifest.files.push({ source, destination, source_sha256: hash(readFileSync(resolve(root, source))), port_sha256: hash(content), symbols, changes: [] });
}
for (const name of ['cjk-chars', 'utf16-slice', 'expect']) { const source = `packages/normalization-core/src/${name}.ts`; record(source, `${prefix}normalization/${name}.ts`, readFileSync(resolve(root, source), 'utf8')); }
for (const name of ['hash', 'embedding-inputs']) { const source = `packages/memory-host-sdk/src/host/${name}.ts`; record(source, `${prefix}host/${name}.ts`, readFileSync(resolve(root, source), 'utf8')); }
const source = 'packages/memory-host-sdk/src/host/internal.ts';
const input = readFileSync(resolve(root, source), 'utf8'); const file = ts.createSourceFile(source, input, ts.ScriptTarget.Latest, true);
const names = ['MemoryChunk', 'MEMORY_CHUNKING_VERSION', 'CuratedMarkdownEntry', 'splitCuratedMarkdownEntries', 'chunkMarkdown', 'remapChunkLines', 'parseEmbedding', 'cosineSimilarity'];
const nodes = file.statements.filter(node => names.includes(node.name?.text) || (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => names.includes(d.name.getText(file)))));
if (nodes.length !== names.length) throw new Error('Missing chunking extraction symbol');
const imports = `import { hashText } from './hash.js';\nimport { buildTextEmbeddingInput, type EmbeddingInput } from './embedding-inputs.js';\nimport type { MemoryEntryProvenance } from './types.js';\nimport { CHARS_PER_TOKEN_ESTIMATE, estimateStringChars } from '../normalization/cjk-chars.js';\nimport { truncateUtf16Safe } from '../normalization/utf16-slice.js';\n`;
record(source, `${prefix}host/chunking.ts`, imports + nodes.map(n => n.getFullText(file)).join('\n') + '\n', names);
const testSource = 'packages/memory-host-sdk/src/host/internal.test.ts'; const testText = readFileSync(resolve(root, testSource), 'utf8');
const tests = ts.createSourceFile(testSource, testText, ts.ScriptTarget.Latest, true); const cases = [];
function visit(node) { if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'it' && /chunkMarkdown\(|stripMemoryAnnotationCarriers\(/.test(node.getText(tests))) cases.push(node.getFullText(tests)); else ts.forEachChild(node, visit); }
visit(tests);
if (cases.length !== 6) throw new Error('Unexpected chunking test inventory');
record(testSource, `${prefix}host/chunking.test.ts`, `import { describe, it, expect } from 'vitest';\nimport { chunkMarkdown, remapChunkLines } from './chunking.js';\nimport { stripMemoryAnnotationCarriers } from './curated-annotations.js';\nimport { expectDefined } from '../normalization/expect.js';\ndescribe('ported memory chunking', () => {\n${cases.join('\n')}\n});\n`, ['six original chunking/annotation test cases; assertions unchanged']);
writeFileSync('vendor-manifest.json', JSON.stringify(manifest, null, 2) + '\n');
