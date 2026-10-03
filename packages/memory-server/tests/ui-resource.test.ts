import { describe, expect, it, vi } from 'vitest';
import { resourceForKey, startResourceRequest } from '../ui/resource-state.js';
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('dashboard scoped resource state', () => {
  it('hides another namespace before effect cleanup', () => {
    expect(resourceForKey('/agents/beta/notes', {key:'/agents/alpha/notes', phase:'success', data:{content:'alpha'}, error:''})).toEqual({key:'/agents/beta/notes', phase:'pending', data:null, error:''});
  });
  it('hides previous document, date and dream scope', () => {
    for (const [previous, next] of [['notes/a','notes/b'], ['changes/2026-10-01','changes/2026-10-02'], ['dreams/one','dreams/two']]) {
      expect(resourceForKey(next!, {key:previous!, phase:'success', data:'earlier data', error:''}).data).toBeNull();
    }
  });
  it('projects a disabled resource as idle without retained data or errors', () => {
    expect(resourceForKey(null, {key:'carlos', phase:'error', data:null, error:'private detail'})).toEqual({key:null, phase:'idle', data:null, error:''});
  });
  it('keeps a matching snapshot', () => {
    const snapshot = {key:'same', phase:'success' as const, data:'value', error:''};
    expect(resourceForKey('same', snapshot)).toBe(snapshot);
  });
  it('aborts transport and ignores late success even if load ignores abort', async () => {
    let finish!: (value:string) => void;
    const settle=vi.fn(); const request=startResourceRequest(() => new Promise<string>(resolve => {finish=resolve;}),settle);
    await flush(); request.cancel(); finish('late'); await flush();
    expect(request.signal.aborted).toBe(true); expect(settle).not.toHaveBeenCalled();
  });
  it('ignores late rejection after context cleanup', async () => {
    let reject!: (reason:Error) => void; const settle=vi.fn();
    const request=startResourceRequest(() => new Promise<string>((_,fail)=>{reject=fail;}),settle);
    await flush(); request.cancel(); reject(Error('earlier namespace failed')); await flush(); expect(settle).not.toHaveBeenCalled();
  });
  it('settles current failure without stale data', async () => {
    const settle=vi.fn(); startResourceRequest(async()=>{throw Error('unavailable');},settle); await flush();
    expect(settle).toHaveBeenCalledWith({phase:'error', data:null, error:'unavailable'});
  });
  it('settles current success and clears its error', async () => {
    const settle=vi.fn(); startResourceRequest(async()=>({value:42}),settle); await flush();
    expect(settle).toHaveBeenCalledWith({phase:'success', data:{value:42}, error:''});
  });
  it('does not turn cancellation into an error banner', async () => {
    const settle=vi.fn(); startResourceRequest(async()=>{throw Object.assign(Error('cancelled'),{name:'AbortError'});},settle); await flush(); expect(settle).not.toHaveBeenCalled();
  });
});
