import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindDreamWorkspace } from '../src/dreaming/state.js';
export async function withStateDirEnv<T>(prefix:string,task:(params:{tempRoot:string})=>Promise<T>) {
 const tempRoot=await mkdtemp(join(tmpdir(),prefix));const release=bindDreamWorkspace(tempRoot,'artifact-agent');
 try{return await task({tempRoot});}finally{release();await rm(tempRoot,{recursive:true,force:true});}
}
