import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const manifest = JSON.parse(readFileSync(new URL('../vendor-manifest.json', import.meta.url), 'utf8'));
for (const file of manifest.files) {
  const actual = createHash('sha256').update(readFileSync(new URL('../' + file.destination, import.meta.url))).digest('hex');
  if (actual !== file.port_sha256) throw new Error(`Undocumented port change: ${file.destination}. Review and update vendor-manifest.json.`);
}
console.log(`Verified ${manifest.files.length} ported files from ${manifest.revision}`);
