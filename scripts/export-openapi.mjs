import { writeFile } from 'node:fs/promises';
import { memoryOpenApi } from '../packages/memory-client/dist/openapi.js';
await writeFile(new URL('../api/openapi.json', import.meta.url), JSON.stringify(memoryOpenApi(), null, 2) + '\n');
