import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { GatewayCompletion } from '../packages/memory-server/dist/completion.js';
import { HttpEmbeddings } from '../packages/memory-core/dist/search/embeddings.js';
const require = createRequire(new URL('../packages/memory-server/package.json', import.meta.url));
const path = process.argv[2];
if (!path) throw Error('Usage: node scripts/validate-providers.mjs <existing-service-config> [capture.json]');
const config = require('yaml').parse(await readFile(path, 'utf8'));
const baseUrl = config.gateway.base_url;
const token = config.gateway.bearer_token;
const capture = { source: 'live-provider', recorded_at: new Date().toISOString(), endpoint: baseUrl, completion_model: 'MainModel', embedding_model: 'Qwen/Qwen3-Embedding-8B', exchanges: [] };
const recordedFetch = async (input, init) => {
  const response = await fetch(input, init);
  if (new URL(String(input)).pathname.endsWith('/responses')) {
    const body = await response.clone().text();
    assert(!body.includes(token), 'Provider unexpectedly included a credential');
    capture.exchanges.push({ request: JSON.parse(init.body), status: response.status, body });
  }
  return response;
};
const completion = new GatewayCompletion({ baseUrl, token, model: 'MainModel', contextWindow: 32768, agents: { validation: {} }, fetch: recordedFetch });
const embeddings = new HttpEmbeddings({ baseUrl, token, model: capture.embedding_model });
const outcomes = await Promise.allSettled([
  completion.complete({ agentId: 'validation', message: 'Reply with exactly: Memory provider validation passed.' }),
  embeddings.embed(['Orchard backups use Glacier.', 'Archive storage in Glacier protects orchard backups.'], AbortSignal.timeout(60000)),
]);
for (const [i, outcome] of outcomes.entries()) {
  const name = i ? 'embeddings' : 'completion';
  if (outcome.status === 'rejected') { console.error(name + ': ' + String(outcome.reason?.message ?? outcome.reason).replaceAll(token, '[REDACTED]')); process.exitCode = 1; continue; }
  if (i) {
    const vectors = outcome.value;
    assert.equal(vectors.length, 2); assert(vectors[0].length > 0);
    assert.equal(vectors[0].length, vectors[1].length); assert(vectors.flat().every(Number.isFinite));
    capture.embedding_dimensions = vectors[0].length;
    console.log(JSON.stringify({ embeddings: 'passed', dimensions: vectors[0].length }));
  } else { capture.completion_text = outcome.value.text; console.log(JSON.stringify({ completion: 'passed', text: outcome.value.text })); }
}
if (process.argv[3]) {
  const target = resolve(process.argv[3]); await mkdir(dirname(target), { recursive: true });
  const text = JSON.stringify(capture, null, 2) + '\n'; assert(!text.includes(token)); await writeFile(target, text);
}
