export type ResourcePhase = 'idle' | 'pending' | 'success' | 'error';
export interface ResourceResult<T> { phase: ResourcePhase; data: T | null; error: string }
export interface ResourceSnapshot<T> extends ResourceResult<T> { key: string | null }

export function resourceForKey<T>(key: string | null, snapshot: ResourceSnapshot<T>): ResourceSnapshot<T> {
  return snapshot.key === key ? snapshot : { key, phase: key ? 'pending' : 'idle', data: null, error: '' };
}

export function startResourceRequest<T>(load: (signal: AbortSignal) => Promise<T>, settle: (result: ResourceResult<T>) => void) {
  const controller = new AbortController();
  let active = true;
  void Promise.resolve().then(() => load(controller.signal)).then(data => {
    if (active) settle({ phase: 'success', data, error: '' });
  }).catch(cause => {
    if (active && (cause as Error).name !== 'AbortError') settle({ phase: 'error', data: null, error: (cause as Error).message });
  });
  return { signal: controller.signal, cancel: () => { active = false; controller.abort(); } };
}
