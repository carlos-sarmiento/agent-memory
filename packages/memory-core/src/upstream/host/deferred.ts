import { createDeferredCore } from "./deferred-core.js";
export function createDeferred<T>() {
  return createDeferredCore<T>();
}
