import { useEffect, useRef, useState } from 'react';

export const MEDIA_LOADING_NOTICE_DELAY_MS = 160;

export interface VisibleMediaLoading {
  visible: { key: string; startedAt: number } | null;
  startedAt: ReadonlyMap<string, number>;
}

/** Delay surfacing a media-loading fallback so short loads never flash a notice. */
export function useVisibleMediaLoading(mediaLoadingKeys: readonly string[]): VisibleMediaLoading {
  const startedAtRef = useRef(new Map<string, number>());
  const [visible, setVisible] = useState<{ key: string; startedAt: number } | null>(null);
  useEffect(() => {
    const startedAt = startedAtRef.current;
    const activeKeys = new Set(mediaLoadingKeys);
    for (const key of startedAt.keys()) {
      if (!activeKeys.has(key)) startedAt.delete(key);
    }
    const now = Date.now();
    for (const key of mediaLoadingKeys) {
      if (!startedAt.has(key)) startedAt.set(key, now);
    }
    let nextKey: string | undefined;
    let nextVisibleAt = Number.POSITIVE_INFINITY;
    for (const key of mediaLoadingKeys) {
      const visibleAt = startedAt.get(key)! + MEDIA_LOADING_NOTICE_DELAY_MS;
      if (visibleAt < nextVisibleAt) {
        nextKey = key;
        nextVisibleAt = visibleAt;
      }
    }
    if (!nextKey) return undefined;
    const nextStartedAt = startedAt.get(nextKey)!;
    const timeout = window.setTimeout(
      () => setVisible({ key: nextKey, startedAt: nextStartedAt }),
      Math.max(0, nextVisibleAt - now),
    );
    return () => window.clearTimeout(timeout);
  }, [mediaLoadingKeys]);
  return { visible, startedAt: startedAtRef.current };
}
