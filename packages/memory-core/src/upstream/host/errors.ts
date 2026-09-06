import { formatErrorMessage as formatSharedErrorMessage } from '../normalization/error-coercion.js';
export { extractErrorCode, readErrorName } from '../normalization/error-coercion.js';
export * from './scoped-runtime-error.js';
let redact=(text:string)=>text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi,'Bearer [redacted]');
export function configureDreamingErrorRedactor(redactor:(text:string)=>string){redact=redactor;}
export function formatErrorMessage(error:unknown){return formatSharedErrorMessage(error,{redact});}
