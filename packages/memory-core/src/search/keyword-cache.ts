import type { DatabaseSync } from 'node:sqlite';

/** Cache repeated lexical probes, not final rankings or embeddings.
 * Scope and index generation are part of the key; callers receive fresh rows.
 */
export class KeywordReadCache {
  private generation = '';
  private bytes = 0;
  private entries = new Map<string, { rows: unknown[]; bytes: number }>();
  constructor(private db: DatabaseSync, private maxBytes = 4 * 1024 * 1024) {}
  scoped(generation: string, agents: string[], tags: string[]): DatabaseSync {
    if (generation !== this.generation) { this.entries.clear(); this.bytes = 0; this.generation = generation; }
    const scope = JSON.stringify([generation, agents, tags]);
    return new Proxy(this.db, { get: (target, property) => {
      if (property !== 'prepare') {
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        return new Proxy(statement, { get: (stmt, method) => {
          const value = Reflect.get(stmt, method);
          if (typeof value !== 'function') return value;
          if (method !== 'all' || !/^\s*(SELECT|WITH)\b/i.test(sql)) return value.bind(stmt);
          return (...args: unknown[]) => {
            const key = JSON.stringify([scope, sql, args]);
            const cached = this.entries.get(key);
            if (cached) { this.entries.delete(key); this.entries.set(key,cached); return structuredClone(cached.rows); }
            const rows = value.apply(stmt,args) as unknown[];
            const bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(rows));
            if (bytes <= this.maxBytes) {
              while (this.entries.size && (this.entries.size >= 512 || this.bytes + bytes > this.maxBytes)) {
                const oldest = this.entries.keys().next().value!;
                this.bytes -= this.entries.get(oldest)!.bytes; this.entries.delete(oldest);
              }
              this.entries.set(key, { rows: structuredClone(rows), bytes }); this.bytes += bytes;
            }
            return rows;
          };
        } });
      };
    } });
  }
}
