/** Explicit service configuration replaces ambient OpenClaw logging settings. */
export type OpenClawConfig = { logging?: { redactPatterns?: string[] } };
let config: OpenClawConfig['logging'];
export function readLoggingConfig(){return config;}
export function configureMemoryRedaction(patterns?:string[]){config=patterns?{redactPatterns:[...patterns]}:undefined;}
