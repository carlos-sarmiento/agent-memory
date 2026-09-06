import { AsyncLocalStorage } from 'node:async_hooks';
export interface ConsolidationSources {content:string;operations:Array<{candidateKey:string;resultEntry:string;priorEntries:string[]}>}
const observations=new AsyncLocalStorage<{active:boolean;plans:ConsolidationSources[]}>();
export function observeConsolidationSources(plan:ConsolidationSources){const state=observations.getStore();if(state?.active)state.plans.push(structuredClone(plan));}
export async function withConsolidationSources<T>(task:()=>Promise<T>){const state={active:true,plans:[] as ConsolidationSources[]};return observations.run(state,async()=>{try{return{result:await task(),plans:state.plans};}finally{state.active=false;}});}
