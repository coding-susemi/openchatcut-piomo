import { useLayoutEffect, useRef } from 'react';
import type { ProjectDoc, TimelineState } from './types';

const SELECTION_KEYS = new Set(['selectedId', 'selectedIds']);

function contentKeyChanged(previous: object, next: object, key: string): boolean {
  return (previous as Record<string, unknown>)[key] !== (next as Record<string, unknown>)[key];
}

function contentKeys(previous: object, next: object): Set<string> {
  return new Set([...Object.keys(previous), ...Object.keys(next)]);
}

export function timelineContentStable(previous: TimelineState, next: TimelineState): boolean {
  if (previous === next) return true;
  for (const key of contentKeys(previous, next)) {
    if (SELECTION_KEYS.has(key)) continue;
    if (contentKeyChanged(previous, next, key)) return false;
  }
  return true;
}

export function projectContentStable(previous: ProjectDoc, next: ProjectDoc): boolean {
  if (previous === next) return true;
  for (const key of contentKeys(previous, next)) {
    if (key === 'timelines') continue;
    if (contentKeyChanged(previous, next, key)) return false;
  }
  if (previous.timelines.length !== next.timelines.length) return false;
  return previous.timelines.every((timeline, index) => (
    timelineContentStable(timeline, next.timelines[index]!)
  ));
}

function useContentStable<T>(value: T, stable: (previous: T, next: T) => boolean): T {
  const cache = useRef<{ value: T } | null>(null);
  if (!cache.current) cache.current = { value };
  const result = stable(cache.current.value, value) ? cache.current.value : value;
  useLayoutEffect(() => {
    if (!cache.current || !stable(cache.current.value, value)) cache.current = { value };
  }, [stable, value]);
  return result;
}

export function useContentStableTimeline<T extends TimelineState>(value: T): T {
  return useContentStable(value, timelineContentStable);
}

export function useContentStableProject(value: ProjectDoc): ProjectDoc {
  return useContentStable(value, projectContentStable);
}
