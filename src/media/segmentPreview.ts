import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { effectiveColorPipeline, projectColorPipeline } from '../gl/colorPipeline';
import { buildTimelineSegments, displayOwnerAt, type TimelineSegments, type SegmentProject,
  type AudioSegment, type VideoSegment } from '../editor/segmentModel';
import { videoGrid } from '../editor/segmentHash';
import { frameRateFromFps } from '../editor/ticks';
import { chunkSample, tickAudioOutput, tickPcmSource } from '../editor/tickAudioOutput';
import { clipFadeFactor } from '../editor/clipFade';
import { volumeAtFrame } from '../editor/keyframes';
import { hasOperationalTranscript } from '../transcript/types';
import type { Timeline } from '../editor/types';
import type { SegmentSpec } from '../../server/segment-cache/renderer';

type Segment = VideoSegment | AudioSegment;
export interface SegmentSnapshot {
  /** Render projection with the effective pipeline, never a mutated authored document. */
  project: SegmentProject;
  timelineId: string;
  model: TimelineSegments;
  ready: ReadonlyMap<string, string>;
}

// Only the active PreviewPanel publishes bar state; cache URIs never enter the document.
let current: SegmentSnapshot | null = null;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
const snapshot = () => current;
export const useRenderBarSnapshot = () => useSyncExternalStore(subscribe, snapshot, snapshot);
function publish(value: SegmentSnapshot | null) { current = value; for (const cb of listeners) cb(); }

export function cachedPictureAt(s: SegmentSnapshot | null, frame: number) {
  if (s?.project.colorPipeline !== 'linear-f32') return null;
  const owner = displayOwnerAt(s.model.video, frame);
  const src = owner?.cacheKey && s.ready.get(owner.cacheKey);
  return owner && src ? { owner, src, offset: frame - owner.decodeFrameRange[0] } : null;
}

export function specFor(seg: Segment, project: SegmentProject, t: Timeline): SegmentSpec {
  if (!seg.cacheKey || !seg.contentHash) throw Error('uncacheable segment');
  const grid = seg.kind === 'video' ? { kind: seg.kind, decodeFrameRange: seg.decodeFrameRange,
    dispFrameRange: seg.dispFrameRange, outputFrameCount: seg.outputFrameCount, startSubFramePhase: seg.startSubFramePhase,
    startSubFrameFraction: seg.startSubFrameFraction } : { kind: seg.kind, sampleRange: seg.sampleRange,
    outputSampleCount: seg.outputSampleCount, startSubSamplePhase: seg.startSubSamplePhase };
  return { ...grid, cacheKey: seg.cacheKey, contentHash: seg.contentHash, colorPipeline: project.colorPipeline ?? 'srgb-legacy',
    width: t.width, height: t.height, fps: t.fps };
}

async function prepare(seg: Segment, project: SegmentProject, t: Timeline, duration: number, signal: AbortSignal) {
  const requireLinear = () => {
    signal.throwIfAborted();
    if (effectiveColorPipeline(projectColorPipeline(project)) !== 'linear-f32') throw Error('legacy preview stays live');
  };
  requireLinear();
  const spec = specFor(seg, project, t);
  const url = '/api/segment-preview?' + new URLSearchParams({ spec: JSON.stringify(spec) });
  const hit = await fetch(url, { method: 'HEAD', signal, cache: 'no-store' });
  if (hit.ok) return url;
  if (hit.status !== 404) throw Error('segment lookup unavailable');
  const video = seg.kind === 'video';
  const [from, end] = video ? seg.decodeFrameRange : videoGrid({
    start: BigInt(seg.startTick), end: BigInt(seg.endTick),
  }, frameRateFromFps(t.fps)).decodeFrameRange;
  // Limit foreground work/memory; large unbroken clips remain live.
  if (end > duration || end - from > t.fps * 60) throw Error('segment exceeds preview window');
  const save = async (blob: Blob, skip: number) => {
    requireLinear();
    const saved = await fetch(`${url}&skip=${skip}`, { method: 'POST', body: blob, signal });
    if (!saved.ok) throw Error('segment not published');
    return url;
  };
  if (!video && seg.clipIds.length === 1) {
    const item = t.items.find(i => i.id === seg.clipIds[0]);
    // The web renderer rounds each audio frame from a local zero origin.
    // A tick-scheduled clip instead owns floor(sampleBoundary) on the global
    // clock. Use its actual PCM scheduler, especially for the 1601/1602 seam.
    if (item?.kind === 'audio' && item.src && !item.denoisedSrc && !hasOperationalTranscript(item)
      && !t.tracks?.[item.track]?.role && !t.transitions?.some(tr => tr.enabled !== false
        && (tr.outgoingItemId === item.id || tr.incomingItemId === item.id))) {
      const [lo, hi] = seg.sampleRange, plan = tickAudioOutput(item, t.fps);
      const source = await tickPcmSource(item.src, plan, lo, hi, signal);
      if (!source) throw Error('no audio stream');
      const buffer = await (await fetch(source, { signal })).arrayBuffer();
      // tickPcmSource emits the canonical 44-byte pcm_s16le WAV header.
      const view = new DataView(buffer), channels = view.getUint16(22, true);
      for (let frame = from; frame < end; frame++) {
        const n = frame - plan.from;
        const gain = volumeAtFrame(item, n) * clipFadeFactor(n, item.durationInFrames, item.fadeInFrames, item.fadeOutFrames);
        if (gain === 1) continue;
        for (let i = Math.max(lo, chunkSample(frame, t.fps)); i < Math.min(hi, chunkSample(frame + 1, t.fps)); i++)
          for (let c = 0; c < channels; c++) {
            const offset = 44 + 2 * ((i - lo) * channels + c);
            view.setInt16(offset, Math.max(-32768, Math.min(32767, Math.round(view.getInt16(offset, true) * gain))), true);
          }
      }
      return save(new Blob([buffer], { type: 'audio/wav' }), 0);
    }
  }
  const [{ renderMediaOnWeb }, { TimelineComposition }] = await Promise.all([
    import('@remotion/web-renderer'), import('../editor/TimelineComposition'),
  ]);
  signal.throwIfAborted();
  const props = { state: t, project, timelineId: t.id, browserRenderer: true };
  const result = await renderMediaOnWeb({
    composition: { component: TimelineComposition, id: 'segment-preview', defaultProps: props,
      width: t.width, height: t.height, fps: t.fps, durationInFrames: duration },
    inputProps: props, frameRange: [from, end - 1], signal, pageResponsiveness: 'high',
    ...(video ? { container: 'mp4', videoCodec: 'h264', audioCodec: null, muted: true, videoBitrate: 'very-high' }
      : { container: 'wav', videoCodec: null, audioCodec: 'pcm-s16', sampleRate: 48000 }),
  });
  const blob = await result.getBlob();
  const skip = video ? 0 : seg.sampleRange[0] - chunkSample(from, t.fps);
  return save(blob, skip);
}

export function useSegmentPreview(authored: SegmentProject, timelineId: string, duration: number) {
  const effective = effectiveColorPipeline(projectColorPipeline(authored));
  // Hash, read, render, and publish from one projection. A fallback renderer
  // must neither consume a linear picture nor produce one under a linear key.
  const project = useMemo(() => (authored.colorPipeline ?? 'srgb-legacy') === effective
    ? authored : { ...authored, colorPipeline: effective }, [authored, effective]);
  const [result, setResult] = useState<SegmentSnapshot | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const audioUrls: string[] = [];
    let audioBytes = 0;
    const run = async () => {
      const model = await buildTimelineSegments(project, { timelineId });
      const ready = new Map<string, string>();
      const update = () => {
        abort.signal.throwIfAborted();
        const value = { project, timelineId, model, ready: new Map(ready) };
        publish(value); setResult(value);
      };
      update();
      if (project.colorPipeline !== 'linear-f32') return;
      const timeline = project.timelines.find(t => t.id === timelineId)!;
      for (const seg of [...model.audio, ...model.video]) {
        abort.signal.throwIfAborted();
        if (!seg.cacheKey || ready.has(seg.cacheKey) || (seg.kind === 'audio' ? !seg.outputSampleCount
          : seg.dispFrameRange[0] >= seg.dispFrameRange[1])) continue;
        try {
          let url = await prepare(seg, project, timeline, duration, abort.signal);
          if (seg.kind === 'audio') {
            // Pin the actual bytes while the mix is mounted. An evicted range
            // request inside the live tick-PCM scheduler would cancel playback.
            const response = await fetch(url, { signal: abort.signal });
            if (!response.ok || audioBytes + Number(response.headers.get('Content-Length')) > 64 * 1024 * 1024) continue;
            const blob = await response.blob();
            abort.signal.throwIfAborted();
            url = URL.createObjectURL(blob); audioUrls.push(url); audioBytes += blob.size;
          }
          ready.set(seg.cacheKey, url); update();
        }
        catch { abort.signal.throwIfAborted(); /* decode/codec/space unavailable: still live */ }
      }
    };
    void run().catch(() => { /* superseded plan or nonrenderable graph */ });
    return () => {
      abort.abort();
      for (const url of audioUrls) URL.revokeObjectURL(url);
      if (current?.project === project && current.timelineId === timelineId) publish(null);
    };
  }, [project, timelineId, duration]);
  // Synchronous guard: the first paint of an edit must never consume the previous plan.
  return result?.project === project && result.timelineId === timelineId ? result : null;
}
