import { CoreError } from './client.ts';

// A limit is a terminal result, not permission to retry using unbounded JS.
export async function withCoreFallback<T>(native: () => Promise<T>, js: () => Promise<T>, signal?: AbortSignal) {
  try {
    return { backend: 'sidecar' as const, value: await native() };
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof CoreError && e.code === 'limit_reached') throw e;
    return { backend: 'js' as const, value: await js() };
  }
}
