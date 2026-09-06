import { DatabaseSync } from 'node:sqlite';
import { load } from 'sqlite-vec';
import { ensureSearchSchema } from '../src/search/schema.js';
export function requireNodeSqlite() { return { DatabaseSync }; }
export function ensureMemoryIndexSchema(params: { db: DatabaseSync; cacheEnabled: boolean; ftsEnabled: boolean; ftsTokenizer?: 'unicode61' | 'trigram' }) { return ensureSearchSchema(params.db, params); }
export async function loadSqliteVecExtension({ db }: { db: DatabaseSync }) {
  try { load(db); return { ok: true, error: undefined }; }
  catch (error) { return { ok: false, error: String(error) }; }
}
