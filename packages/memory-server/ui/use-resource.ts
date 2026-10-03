import { useCallback, useEffect, useState } from 'react';

import { resourceForKey, startResourceRequest, type ResourceSnapshot } from './resource-state.js';
export type { ResourcePhase } from './resource-state.js';

// A key mismatch is hidden during render, before effect cleanup runs. Cleanup
// aborts transport and rejects late completions even when a transport ignores abort.
export function useResource<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, retain = false) {
  const [snapshot, setSnapshot] = useState<ResourceSnapshot<T>>({ key: null, phase: 'idle', data: null, error: '' });
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!key) { setSnapshot({ key, phase: 'idle', data: null, error: '' }); return; }
    setSnapshot(previous => ({ key, phase: 'pending', data: retain && previous.key === key ? previous.data : null, error: '' }));
    return startResourceRequest(load, result => setSnapshot({ key, ...result })).cancel;
    // load is deliberately keyed by the complete request URL, not its closure identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revision, retain]);
  const current = resourceForKey(key, snapshot);
  return { ...current, reload };
}
