export type ErrorCode = 'validation' | 'authentication' | 'forbidden' | 'not_found' | 'conflict' | 'too_large' | 'saturated' | 'storage' | 'not_ready';
const statuses: Record<ErrorCode, number> = { validation: 400, authentication: 401, forbidden: 403, not_found: 404, conflict: 409, too_large: 413, saturated: 429, storage: 500, not_ready: 503 };
export class MemoryError extends Error {
  readonly status: number;
  constructor(readonly code: ErrorCode, message: string, options?: ErrorOptions) { super(message, options); this.name = 'MemoryError'; this.status = statuses[code]; }
  get retryable(): boolean { return this.code === 'saturated' || this.code === 'not_ready'; }
  toJSON() { return { error: { code: this.code, message: this.message, retryable: this.retryable } }; }
}
