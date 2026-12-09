import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  browserUndecodableMaster,
  getPreviewSourceMode,
  getQualityMode,
  shouldAutoRequestPreviewProxy,
  shouldPreferMasterPreview,
  subscribeQualityMode,
} from './qualityPolicy';
import type { ProjectDoc, TimelineItem, TimelineState } from '../editor/types';
import { resolveTimelineRenderPlan } from '../editor/sequenceGraph';
import { isPreviewable } from './clipPreview';

export interface PreviewProxySource {
  src: string;
  durationMs: number;
  width: number;
  height: number;
  codec: string;
  longGop: boolean;
}

export type PreviewProxyReadiness =
  | { status: 'not-needed'; reason: string }
  | { status: 'ready'; reason: string; previewSrc: string; thumbnailSrc?: string }
  | { status: 'failed'; reason: string; error: string };

export interface PreviewProxyResponse {
  source: PreviewProxySource;
  proxy: PreviewProxyReadiness;
}

export type PreviewProxyState = PreviewProxyReadiness
  | { status: 'loading'; reason: string }
  | { status: 'unavailable'; reason: string };

interface ProxyEntry {
  codec?: string;
  codecCheck?: Promise<void>;
  masterFailed?: boolean;
  response: PreviewProxyResponse | null;
  promise: Promise<void> | null;
  controller: AbortController | null;
  listeners: Set<() => void>;
  force: boolean;
}

const proxyEntries = new Map<string, ProxyEntry>();
// Runtime-only overrides: never store a chunk/playlist URL or offset in the editable document.
const clipModes = new Map<string, boolean>();
const attachmentListeners = new Set<() => void>();
export const getClipPreviewAttached = (clipId: string) => clipModes.get(clipId);
export function subscribeClipPreview(listener: () => void) {
  attachmentListeners.add(listener);
  return () => { attachmentListeners.delete(listener); };
}
export function setClipPreviewAttached(clipId: string, attached: boolean | undefined, src?: string) {
  if (attached === undefined) clipModes.delete(clipId); else clipModes.set(clipId, attached);
  for (const listener of attachmentListeners) listener();
  if (src) {
    notify(proxyEntry(src));
    // An explicit clip attachment must fetch even with global preview set to original.
    if (attached) return requestPreviewProxy(src, true);
  } else {
    for (const entry of proxyEntries.values()) notify(entry);
  }
}
export function clipPreviewSrc(id: string, src: string, proxy: PreviewProxyState) {
  if (requiresProxy(src)) return resolvePreviewSrc(src, proxy);
  if (clipModes.get(id) === false) return src;
  if (clipModes.get(id) && proxy.status === 'ready') return proxy.previewSrc;
  return resolvePreviewSrc(src, proxy);
}

function proxyEntry(src: string): ProxyEntry {
  let entry = proxyEntries.get(src);
  if (!entry) {
    entry = { response: null, promise: null, controller: null, listeners: new Set(), force: false };
    proxyEntries.set(src, entry);
  }
  return entry;
}

function notify(entry: ProxyEntry): void {
  for (const listener of entry.listeners) listener();
}

async function responseError(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return typeof body?.error === 'string' ? body.error : `preview proxy request failed (${response.status})`;
}

function failedResponse(src: string, error: unknown): PreviewProxyResponse {
  return {
    source: { src, durationMs: 0, width: 0, height: 0, codec: '', longGop: false },
    proxy: {
      status: 'failed',
      reason: 'proxy-request-failed',
      error: error instanceof Error ? error.message : String(error),
    },
  };
}

async function loadProxy(src: string, force: boolean, entry: ProxyEntry): Promise<void> {
  if (entry.promise) {
    await entry.promise;
    if (force && !entry.force && entry.response?.proxy.status !== 'ready') await loadProxy(src, true, entry);
    return;
  }
  if (entry.response && (!force || entry.response.proxy.status === 'ready')) return;
  entry.force = force;
  entry.response = null;
  notify(entry);
  const query = `src=${encodeURIComponent(src)}${force ? '&force=1' : ''}`;
  const controller = new AbortController();
  entry.controller = controller;
  entry.promise = fetch(`/api/preview-proxy?${query}`, { signal: controller.signal })
    .then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      entry.response = await response.json() as PreviewProxyResponse;
      if (entry.response.source.codec) entry.codec = entry.response.source.codec;
    })
    .catch((error) => {
      if (!controller.signal.aborted) entry.response = failedResponse(src, error);
    })
    .finally(() => {
      if (entry.controller === controller) entry.controller = null;
      entry.promise = null;
      notify(entry);
    });
  await entry.promise;
}

export function requestPreviewProxy(src: string, force = false): Promise<void> {
  if (!isPreviewable(src)) return Promise.resolve();
  return loadProxy(src, force, proxyEntry(src));
}

export function reportPreviewPlaybackFailure(src: string, failedMaster: boolean): void {
  const entry = proxyEntry(src);
  if (failedMaster) {
    if (entry.masterFailed) return;
    entry.masterFailed = true;
    notify(entry);
    if (entry.response?.proxy.status !== 'ready') void requestPreviewProxy(src, true);
    return;
  }
  if (entry.response?.proxy.status !== 'ready') return;
  entry.response = {
    ...entry.response,
    proxy: { status: 'failed', reason: 'proxy-playback-failed', error: 'preview proxy failed to play' },
  };
  notify(entry);
}

export function handlePreviewVideoError(
  sources: ReadonlyArray<{ src: string; proxy: PreviewProxyState }>, failedUrl: string, base: string,
) {
  // Remotion adds a temporal fragment (#t=...) to the native fallback src.
  // Compare the requested resource, retaining query parameters such as proxy epoch.
  const resource = (url: string) => new URL(url, base).href.split('#', 1)[0];
  const failed = resource(failedUrl);
  for (const { src, proxy } of sources) {
    const master = resource(src) === failed;
    if (master || (proxy.status === 'ready' && resource(proxy.previewSrc) === failed)) {
      reportPreviewPlaybackFailure(src, master);
      return;
    }
  }
}

export function mediaPosterUrl(src: string | undefined): string | undefined {
  return isPreviewable(src) ? `/api/media-poster?src=${encodeURIComponent(src)}` : undefined;
}

function requiresProxy(src: string | undefined): boolean {
  if (!src) return false;
  const entry = proxyEntries.get(src);
  return browserUndecodableMaster(entry?.codec, entry?.masterFailed);
}

function stateFor(src: string | undefined): PreviewProxyState {
  if (!isPreviewable(src)) return { status: 'unavailable', reason: 'non-local-source' };
  const entry = proxyEntry(src);
  if (!entry.response) {
    return shouldAutoRequestPreviewProxy(undefined, undefined, requiresProxy(src))
      ? { status: 'loading', reason: 'checking-source' }
      : { status: 'not-needed', reason: 'preview-source-original' };
  }
  return entry.response.proxy;
}

function subscribe(sources: readonly string[], listener: () => void): () => void {
  for (const src of sources) proxyEntry(src).listeners.add(listener);
  return () => {
    for (const src of sources) {
      const entry = proxyEntries.get(src);
      if (!entry) continue;
      entry.listeners.delete(listener);
      // StrictMode and adjacent cuts can resubscribe in the same commit.
      if (!entry.listeners.size && entry.promise) queueMicrotask(() => {
        if (entry.listeners.size || !entry.promise) return;
        entry.controller?.abort();
        if (proxyEntries.get(src) === entry) {
          proxyEntries.delete(src);
          // A new subscriber must not resurrect a runtime-rejected master.
          if (entry.masterFailed) proxyEntry(src).masterFailed = true;
        }
      });
    }
  };
}

function useQualitySnapshot() {
  // Separate stable snapshots: getSnapshot must return a cached value, or
  // useSyncExternalStore re-renders forever on every new object literal.
  const mode = useSyncExternalStore(subscribeQualityMode, getQualityMode, getQualityMode);
  const preview = useSyncExternalStore(subscribeQualityMode, getPreviewSourceMode, getPreviewSourceMode);
  return { mode, preview };
}

async function probeMasterCodec(src: string): Promise<string> {
  if (isPreviewable(src)) {
    const response = await fetch('/api/preview-proxy?' + new URLSearchParams({ src, codecOnly: '1' }));
    if (!response.ok) throw Error('codec probe failed');
    const { codec } = await response.json();
    return typeof codec === 'string' ? codec : '';
  }
  // Blob and remote sources cannot be sent to ffprobe. Read their container
  // metadata with the same demuxer as the Player, without binding to <video>.
  const { Input, ALL_FORMATS, UrlSource } = await import('mediabunny');
  const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(src) });
  try {
    const track = await input.getPrimaryVideoTrack();
    const codec = await track?.getCodec();
    return codec === 'avc' ? 'h264' : codec ?? '';
  } finally { input.dispose(); }
}

/** One metadata-only check per master; only incompatible originals need a derivative. */
export async function preparePreviewSource(src: string, mode = getQualityMode(), preview = getPreviewSourceMode(), signal?: AbortSignal) {
  const entry = proxyEntry(src);
  if ((!isPreviewable(src) || shouldPreferMasterPreview(mode, preview)) && entry.codec === undefined && !entry.masterFailed) {
    entry.codecCheck ??= probeMasterCodec(src)
      .then(codec => { entry.codec = codec; })
      .catch(() => { entry.codec = ''; })
      .finally(() => { notify(entry); });
    await entry.codecCheck;
  }
  if (!signal?.aborted && shouldAutoRequestPreviewProxy(mode, preview, requiresProxy(src))) {
    // An automatic compatibility check is not an explicit retry of a failed derivative.
    if (entry.response?.proxy.status === 'failed') return;
    await requestPreviewProxy(src, preview === 'proxy' || entry.masterFailed);
  }
}

function useProxySources(sources: readonly string[]): number {
  const [revision, setRevision] = useState(0);
  const quality = useQualitySnapshot();
  useEffect(() => {
    const bump = () => setRevision((value) => value + 1);
    const unsubscribe = subscribe(sources, bump);
    // Only fetch proxies when policy/source mode expects them.
    const controller = new AbortController();
    for (const src of sources) void preparePreviewSource(src, quality.mode, quality.preview, controller.signal);
    return () => { controller.abort(); unsubscribe(); };
  }, [sources, quality.mode, quality.preview]);
  // Re-resolve preview src when quality/preview-source mode flips even if proxy cache is quiet.
  useEffect(() => {
    setRevision((value) => value + 1);
  }, [quality.mode, quality.preview]);
  return revision;
}

/** null = server preview pending/unavailable; never a URL to bind to <video>. */
export function resolvePreviewSrc(src: string | undefined, proxy: PreviewProxyState): string | null {
  const required = requiresProxy(src);
  if (shouldPreferMasterPreview(undefined, undefined, required)) return src ?? null;
  return proxy.status === 'ready' ? proxy.previewSrc : required ? null : src ?? null;
}

// Native <video> cannot always demux the VOD playlist. A frame picker needs the
// window containing its actual master time, not the media-pool thumbnail at t=0.
export function nativePreviewFrame(src: string | undefined, proxy: PreviewProxyState, time?: number) {
  if (proxy.status !== 'ready' || src !== proxy.previewSrc || !proxy.thumbnailSrc) return { src, offset: 0 };
  if (time === undefined) return { src: proxy.thumbnailSrc, offset: 0 };
  const center = Math.max(0, Math.floor(time / 4) * 4);
  const url = new URL(proxy.thumbnailSrc, 'http://localhost');
  if (!url.searchParams.has('segment')) return { src, offset: 0 };
  url.searchParams.set('timeMs', String(center * 1000));
  return { src: url.pathname + url.search, offset: Math.max(0, center - 4) };
}

export function usePreviewMediaSource(src: string | undefined, enabled = true, time?: number) {
  const source = enabled && src ? src : '';
  const sources = useMemo(() => source ? [source] : [], [source]);
  const revision = useProxySources(sources);
  const proxy = stateFor(source || undefined);
  // HTMLVideoElement on pool thumbnails cannot demux an HLS playlist on all desktop platforms.
  const resolved = resolvePreviewSrc(src, proxy) ?? undefined;
  const { src: previewSrc, offset } = nativePreviewFrame(resolved, proxy, time);
  return {
    sourceSrc: src,
    previewSrc,
    offset,
    posterSrc: mediaPosterUrl(source || undefined),
    proxy,
    requestFallback: useCallback(() => {
      if (src) reportPreviewPlaybackFailure(src, previewSrc === src);
    }, [src, previewSrc]),
    revision,
  };
}

export function projectPlaybackItem(item: TimelineItem): TimelineItem {
  if (item.kind !== 'video' || !item.src) return item;
  const previewSrc = clipPreviewSrc(item.id, item.src, stateFor(item.src)) ?? undefined;
  return previewSrc !== item.src ? { ...item, src: previewSrc } : item;
}

export function usePreviewTimelineState(state: TimelineState) {
  const sources = useMemo(() => [...new Set(state.items
    .filter((item) => item.kind === 'video' && item.src)
    .map((item) => item.src!))].sort(), [state.items]);
  const revision = useProxySources(sources);
  const previewState = useMemo<TimelineState>(() => {
    void revision; // recompute when the proxy cache bumps (proxies live in module state)
    return {
      ...state,
      items: state.items.map(projectPlaybackItem),
    };
  }, [state, revision]);
  const proxies = sources.map((src) => ({ src, proxy: stateFor(src) }));
  return {
    state: previewState,
    proxies,
    requestFallback: reportPreviewPlaybackFailure,
  };
}

/** Resolve preview proxies across the complete reachable nested-sequence graph. */
export function usePreviewProjectDoc(project: ProjectDoc, timelineId: string) {
  const plan = useMemo(() => resolveTimelineRenderPlan(project, timelineId), [project, timelineId]);
  const reachable = useMemo(() => new Set(plan.timelineIds), [plan.timelineIds]);
  const sources = useMemo(() => [...new Set(project.timelines
    .filter((timeline) => reachable.has(timeline.id))
    .flatMap((timeline) => timeline.items)
    .filter((item) => item.kind === 'video' && item.src)
    .map((item) => item.src!))].sort(), [project.timelines, reachable]);
  const revision = useProxySources(sources);
  const previewProject = useMemo<ProjectDoc>(() => {
    void revision; // recompute when the proxy cache bumps (proxies live in module state)
    return {
      ...project,
      timelines: project.timelines.map((timeline) => ({
        ...timeline,
        items: timeline.items.map(projectPlaybackItem),
      })),
    };
  }, [project, revision]);
  const state = previewProject.timelines.find((timeline) => timeline.id === timelineId)!;
  return {
    project: previewProject,
    state,
    plan,
    proxies: sources.map((src) => ({ src, proxy: stateFor(src) })),
    requestFallback: reportPreviewPlaybackFailure,
  };
}
