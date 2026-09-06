/** A failed scratch write must not leave a sibling writing after its lock exits. */
export async function settleDreamWrites(writes:Promise<unknown>[]):Promise<void>{
 const results=await Promise.allSettled(writes);
 for(const result of results)if(result.status==='rejected')throw result.reason;
}
