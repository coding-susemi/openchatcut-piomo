import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useCapturedFrame } from '../gl/capturedFrame';
import type { ColorPipeline } from '../gl/colorPipeline';
import { cancelRender, continueRender, delayRender, useBufferState } from 'remotion';
import { chunkSample, tickAudioOutput, tickPcmSource, type TickAudioOutput } from './tickAudioOutput';
import { framePositionToTick, frameRateFromFps, toTickString } from './ticks';
import { itemTickWindow, timingPatch } from './reducerTickTiming';
import {
  Audio as BrowserAudio,
  Video as BrowserVideo,
  type AudioProps as BrowserAudioProps,
  type VideoProps as BrowserVideoProps,
} from '@remotion/media';
import { AbsoluteFill, Audio as ServerAudio, Img, OffthreadVideo, Sequence, useCurrentFrame, useVideoConfig } from 'remotion';
import { ClipFx } from '../gl/ClipFx';
import { firstGlEffect } from '../gl/clipEffects';
import { selectEffectPreviewAdapter, type SelectedPreviewStatusListener } from '../gl/previewAdapter';
import { itemEditOpts, keptTickSegments } from '../transcript/edit';
import { hasOperationalTranscript } from '../transcript/types';
import { voiceIsolationMix } from '../audio/voiceMix';

import { backgroundFillAppearanceFor, backgroundFillFilter } from './backgroundFill';
import { appearanceAt } from './clipFade';
import { zoomAt } from './zoom';
import { clipFadeFactor, clipOpacityAt } from './clipFade';
import { volumeAtFrame } from './keyframes';
import { sourceFrameAt } from './sourceLimit';
import { sharedVisualDecoder } from './transitionAudio';
import { offthreadTrimBefore, offthreadVideoTransparent, useRuntimeVideoDecoder } from './serverVideoDecoder';
import type { AspectFit, TimelineItem, TransitionItem } from './types';
import { isAudioTransition } from './types';
import { clampVisualBorderRadius, objectFitInsideVisualFrame, visibleVisualFrameRect } from './visualFrameGeometry';

type RuntimeVideoProps = Pick<BrowserVideoProps, 'src' | 'trimBefore' | 'trimAfter' | 'playbackRate' | 'volume' | 'style' | 'muted'> & {
  browserRenderer: boolean;
};

function RuntimeAudio({ browserRenderer, ...props }: BrowserAudioProps & { browserRenderer: boolean }) {
  return browserRenderer
    ? <BrowserAudio {...props} />
    : <ServerAudio {...props} preservePitch />;
}

export function LinearRasterSource({ item, sources, trimBefore }: {
  item: TimelineItem; sources: Map<string, () => CanvasImageSource | null>; trimBefore?: number;
}) {
  const frame = useCurrentFrame(), { fps } = useVideoConfig();
  const decoder = useRuntimeVideoDecoder();
  const { capturedRef, onVideoFrame } = useCapturedFrame(frame);
  const img = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    sources.set(item.id, () => item.kind === 'video'
      ? capturedRef.current?.frame === frame ? capturedRef.current.canvas : null
      : img.current?.naturalWidth ? img.current : null);
    return () => { sources.delete(item.id); };
  }, [sources, item, frame, capturedRef]);
  const trim = trimBefore ?? sourceFrameAt(item, 0), speed = item.playbackRate ?? 1;
  return <AbsoluteFill style={{ opacity: 0, pointerEvents: 'none' }}>
    {item.kind !== 'video' ? <Img ref={img} src={item.src!} /> : decoder === 'offthread'
      ? <OffthreadVideo src={item.src!} muted playbackRate={speed} trimBefore={offthreadTrimBefore(trim, fps)}
          transparent={offthreadVideoTransparent(item.src!)} onVideoFrame={onVideoFrame} />
      : <BrowserVideo src={item.src!} muted playbackRate={speed} trimBefore={trim} headless onVideoFrame={onVideoFrame} />}
  </AbsoluteFill>;
}

function RuntimeVideo({ browserRenderer, style, ...props }: RuntimeVideoProps) {
  // The Player and browser export always use @remotion/media; only a server
  // render the server marked 'offthread' (Windows, #162) decodes with FFmpeg.
  const decoder = useRuntimeVideoDecoder(browserRenderer);
  const { fps } = useVideoConfig();
  if (decoder === 'offthread') {
    return <OffthreadVideo {...props} trimBefore={offthreadTrimBefore(props.trimBefore, fps)} style={style}
      transparent={offthreadVideoTransparent(props.src)} />;
  }
  const { objectFit, ...browserStyle } = style ?? {};
  return <BrowserVideo {...props} style={browserStyle} objectFit={objectFit as BrowserVideoProps['objectFit']} />;
}

function MixedRuntimeAudio({ item, browserRenderer, volume, ...props }: Omit<BrowserAudioProps, 'src'> & {
  item: TimelineItem;
  browserRenderer: boolean;
}) {
  if (!item.denoisedSrc) {
    return <RuntimeAudio browserRenderer={browserRenderer} {...props} src={item.src!} volume={volume} />;
  }
  const mix = voiceIsolationMix(item.denoiseStrength);
  const scaledVolume = (gain: number): BrowserAudioProps['volume'] => (
    typeof volume === 'function' ? (frame) => volume(frame) * gain : (volume ?? 1) * gain
  );
  return (
    <>
      {mix.dry > 0 && <RuntimeAudio browserRenderer={browserRenderer} {...props} src={item.src!} volume={scaledVolume(mix.dry)} />}
      {mix.wet > 0 && <RuntimeAudio browserRenderer={browserRenderer} {...props} src={item.denoisedSrc} volume={scaledVolume(mix.wet)} />}
    </>
  );
}

function PcmChunk({ src, plan, from, to, browserRenderer, volume }: {
  src: string; plan: TickAudioOutput; from: number; to: number; browserRenderer: boolean; volume: BrowserAudioProps['volume'];
}) {
  const [wav, setWav] = useState<string | null>(null);
  const { delayPlayback } = useBufferState();
  useEffect(() => {
    const abort = new AbortController(), handle = delayRender('Decode tick-aligned audio');
    const playback = delayPlayback();
    let released = false;
    const release = () => { if (!released) { released = true; continueRender(handle); playback.unblock(); } };
    void tickPcmSource(src, plan, from, to, abort.signal).then(result => {
      if (!abort.signal.aborted) setWav(result);
    }).catch(error => { if (!abort.signal.aborted) cancelRender(error); }).finally(release);
    return () => { abort.abort(); release(); };
  }, [src, plan, from, to, delayPlayback]);
  return wav && <RuntimeAudio src={wav} browserRenderer={browserRenderer} volume={volume} />;
}

function ChunkWindow({ item, plan, browserRenderer, volume, fps }: {
  item: TimelineItem; plan: TickAudioOutput; browserRenderer: boolean; volume: (n: number) => number; fps: number;
}) {
  const frame = useCurrentFrame(), size = Math.max(1, Math.ceil(fps * 2));
  const base = Math.max(0, Math.floor(frame / size)) * size;
  const end = Math.min(plan.frames, base + size);
  if (end <= base) return null;
  const mix = item.denoisedSrc ? voiceIsolationMix(item.denoiseStrength) : { dry: 1, wet: 0 };
  return <Sequence from={base} durationInFrames={end - base}>{[[item.src!, mix.dry], [item.denoisedSrc, mix.wet]].map(([src, gain], i) =>
    typeof src === 'string' && typeof gain === 'number' && gain > 0 && <PcmChunk key={i + ':' + base + ':' + src}
      src={src} plan={plan} from={chunkSample(plan.from + base, fps)} to={chunkSample(plan.from + end, fps)}
      browserRenderer={browserRenderer} volume={n => volume(base + n) * gain} />)}</Sequence>;
}

function ScheduledAudio({ item, fps, premountFor, browserRenderer, volume }: {
  item: TimelineItem; fps: number; premountFor: number; browserRenderer: boolean; volume: (n: number) => number;
}) {
  const { startTick, durationTicks, srcInTick, sourceSampleRateHz, playbackRate, startFrame, durationInFrames, srcInFrame } = item;
  const plan = useMemo(() => tickAudioOutput({ startTick, durationTicks, srcInTick, sourceSampleRateHz, playbackRate,
    startFrame, durationInFrames, srcInFrame }, fps), [startTick, durationTicks, srcInTick, sourceSampleRateHz, playbackRate, startFrame, durationInFrames, srcInFrame, fps]);
  return <Sequence from={plan.from} durationInFrames={plan.frames} premountFor={premountFor} name={item.name}>
    {plan.native ? <MixedRuntimeAudio item={item} browserRenderer={browserRenderer} trimBefore={srcInFrame ?? 0} playbackRate={playbackRate ?? 1} volume={volume} />
      : <ChunkWindow item={item} plan={plan} fps={fps} browserRenderer={browserRenderer} volume={volume} />}
  </Sequence>;
}

export function VisualClipSurface({ item, fit, canvasW, canvasH, borderRadius, children }: {
  item: TimelineItem;
  fit: AspectFit;
  canvasW: number;
  canvasH: number;
  borderRadius: number;
  children: React.ReactNode;
}) {
  const sourceWidth = item.kind === 'solid' ? canvasW : item.width ?? canvasW;
  const sourceHeight = item.kind === 'solid' ? canvasH : item.height ?? canvasH;
  const frame = item.kind === 'solid'
    ? { x: 0, y: 0, width: canvasW, height: canvasH }
    : visibleVisualFrameRect(
      { width: canvasW, height: canvasH },
      { width: sourceWidth, height: sourceHeight },
      fit,
    );
  const resolvedRadius = clampVisualBorderRadius(borderRadius, frame);
  return (
    <AbsoluteFill>
      <div style={{
        position: 'absolute',
        left: frame.x,
        top: frame.y,
        width: frame.width,
        height: frame.height,
        overflow: resolvedRadius ? 'hidden' : undefined,
        borderRadius: resolvedRadius ? `${resolvedRadius}px` : undefined,
      }}>
        {children}
      </div>
    </AbsoluteFill>
  );
}

function audioCrossfadeMultiplier(item: TimelineItem, localFrame: number, transitions?: TransitionItem[]): number {
  if (!transitions?.length) return 1;
  let multiplier = 1;
  for (const transition of transitions) {
    if (transition.enabled === false || !isAudioTransition(transition.type)) continue;
    const duration = Math.max(1, transition.durationInFrames);
    if (transition.outgoingItemId === item.id && localFrame >= item.durationInFrames - duration) {
      multiplier *= 1 - Math.min(1, Math.max(0, (localFrame - item.durationInFrames + duration) / duration));
    }
    if (transition.incomingItemId === item.id && localFrame < duration) {
      multiplier *= Math.min(1, Math.max(0, localFrame / duration));
    }
  }
  return multiplier;
}

export function AudioClip({ item, fps, muted, gainAt, transitions, premountFor, browserRenderer, sourceDurationInFrames }: {
  item: TimelineItem;
  fps: number;
  muted: boolean;
  gainAt: (frame: number) => number;
  transitions?: TransitionItem[];
  premountFor: number;
  browserRenderer: boolean;
  /** Length of the underlying media, when the pool knows it. */
  sourceDurationInFrames?: number;
}) {
  const volumeAt = (localFrame: number) => (muted ? 0 : volumeAtFrame(item, localFrame));
  if (!item.src) return null;
  // Hallucinated ASR words on non-speech audio must not silence the clip
  // (see audibleTranscriptSegments); null means play the clip plainly.
  if (item.kind === 'audio' && hasOperationalTranscript(item)) {
    const rate = frameRateFromFps(fps), w = itemTickWindow(item, rate);
    const deleted = new Set(item.deletedWordIdx ?? []);
    const segments = keptTickSegments(item.transcript, deleted, fps, itemEditOpts(item), w.start, w.source, w.source + w.duration)
      .filter(seg => sourceDurationInFrames === undefined || seg.source < framePositionToTick(sourceDurationInFrames, rate));
    if (segments.length && (deleted.size || segments.reduce((sum, seg) => sum + seg.duration, 0n) * 2n >= w.duration)) {
      return <>{segments.map((seg, index) => {
        const timed = { ...item, ...timingPatch(seg.start, seg.duration, seg.source, rate), playbackRate: 1 };
        return <ScheduledAudio key={index} item={timed} fps={fps} browserRenderer={browserRenderer} premountFor={premountFor}
          volume={n => { const local = timed.startFrame - item.startFrame + n;
            return volumeAt(local) * gainAt(item.startFrame + local) * clipFadeFactor(local, item.durationInFrames, item.fadeInFrames, item.fadeOutFrames)
              * audioCrossfadeMultiplier(item, local, transitions); }} />;
      })}</>;
    }
  }
  return (
    <ScheduledAudio item={item} fps={fps} browserRenderer={browserRenderer} premountFor={premountFor}
        volume={(frame) => volumeAt(frame) * gainAt(item.startFrame + frame)
          * clipFadeFactor(frame, item.durationInFrames, item.fadeInFrames, item.fadeOutFrames)
          * audioCrossfadeMultiplier(item, frame, transitions)} />
  );
}

export function ContinuousVideoAudio({ items, muted, gainAt, premountFor, browserRenderer }: {
  items: TimelineItem[];
  muted: boolean;
  gainAt: (frame: number) => number;
  premountFor: number;
  browserRenderer: boolean;
}) {
  const { fps } = useVideoConfig();
  const first = items[0];
  const last = items.at(-1);
  if (!first || !last) return null;
  const duration = last.startFrame + last.durationInFrames - first.startFrame;
  const volume = (frame: number) => {
    const timelineFrame = first.startFrame + frame;
    const item = items.find((candidate) => timelineFrame >= candidate.startFrame
      && timelineFrame < candidate.startFrame + candidate.durationInFrames);
    if (!item || muted) return 0;
    const localFrame = timelineFrame - item.startFrame;
    return volumeAtFrame(item, localFrame) * gainAt(timelineFrame)
      * clipFadeFactor(localFrame, item.durationInFrames, item.fadeInFrames, item.fadeOutFrames);
  };
  return (
    <ScheduledAudio item={{ ...first, durationInFrames: duration, durationTicks: toTickString(
      itemTickWindow(last, frameRateFromFps(fps)).end - itemTickWindow(first, frameRateFromFps(fps)).start) }}
      browserRenderer={browserRenderer} premountFor={premountFor} fps={fps} volume={volume} />
  );
}

export function SharedVideoVisualGroup({ group, fit, canvasW, canvasH, premountFor, browserRenderer }: {
  group: TimelineItem[];
  fit: AspectFit;
  canvasW: number;
  canvasH: number;
  premountFor: number;
  browserRenderer: boolean;
}) {
  const frame = useCurrentFrame();
  const first = group[0];
  const last = group.at(-1);
  if (!first || !last || !first.src) return null;
  const duration = last.startFrame + last.durationInFrames - first.startFrame;
  const timelineFrame = first.startFrame + frame;
  const item = group.find((candidate) => timelineFrame >= candidate.startFrame
    && timelineFrame < candidate.startFrame + candidate.durationInFrames) ?? first;
  const localFrame = timelineFrame - item.startFrame;
  const appearance = appearanceAt(item, localFrame, false, { width: canvasW, height: canvasH });
  const sourceWidth = item.width ?? canvasW;
  const sourceHeight = item.height ?? canvasH;
  const rect = visibleVisualFrameRect(
    { width: canvasW, height: canvasH },
    { width: sourceWidth, height: sourceHeight },
    fit,
  );
  const resolvedRadius = clampVisualBorderRadius(appearance.borderRadius, rect);
  const style: CSSProperties = {
    width: '100%',
    height: '100%',
    objectFit: objectFitInsideVisualFrame(fit),
  };
  let visual = (
    <RuntimeVideo browserRenderer={browserRenderer} {...sharedVisualDecoder(first)} style={style} />
  );
  if (item.zoom) {
    const zoom = zoomAt(item.zoom, localFrame, item.durationInFrames);
    visual = (
      <AbsoluteFill style={{ transform: `scale(${zoom.magnification})`, transformOrigin: `${zoom.focalX * 100}% ${zoom.focalY * 100}%` }}>
        {visual}
      </AbsoluteFill>
    );
  }
  return (
    <Sequence from={first.startFrame} durationInFrames={duration} premountFor={premountFor} name={`${first.name}:visual`}>
      <AbsoluteFill style={{
        opacity: appearance.opacity,
        transform: appearance.foregroundStyle.transform,
        transformOrigin: appearance.foregroundStyle.transformOrigin,
        transformBox: appearance.foregroundStyle.transformBox,
        filter: appearance.foregroundStyle.filter,
        clipPath: appearance.foregroundStyle.clipPath,
      }}>
        <AbsoluteFill>
          <div style={{
            position: 'absolute',
            left: rect.x,
            top: rect.y,
            width: rect.width,
            height: rect.height,
            overflow: resolvedRadius ? 'hidden' : undefined,
            borderRadius: resolvedRadius,
          }}>
            {visual}
          </div>
        </AbsoluteFill>
      </AbsoluteFill>
    </Sequence>
  );
}

export function BackgroundFillLayer({ item, frameOffset, canvasW, canvasH, browserRenderer, colorPipeline }: {
  colorPipeline?: ColorPipeline;
  item: TimelineItem;
  frameOffset: number;
  canvasW: number;
  canvasH: number;
  browserRenderer: boolean;
}) {
  const appearance = backgroundFillAppearanceFor(item, canvasW, canvasH);
  const opacity = clipOpacityAt(item, useCurrentFrame() + frameOffset);
  const trimBefore = sourceFrameAt(item, frameOffset);
  const filters = item.filters;
  const style: CSSProperties = {
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    transform: `scale(${appearance.overscanScale})`,
    filter: backgroundFillFilter(appearance, filters),
  };
  const effect = firstGlEffect(item);
  return (
    <AbsoluteFill aria-hidden style={{ opacity, overflow: 'hidden', pointerEvents: 'none' }}>
      {effect
        ? <AbsoluteFill style={style}>
            <ClipFx item={item} colorPipeline={colorPipeline} fit="cover" width={canvasW} height={canvasH} frameOffset={frameOffset} />
          </AbsoluteFill>
        : item.kind === 'image'
          ? <Img src={item.src!} style={style} />
          : <RuntimeVideo browserRenderer={browserRenderer} src={item.src!} trimBefore={trimBefore}
              playbackRate={item.playbackRate ?? 1} volume={0} muted style={style} />}
    </AbsoluteFill>
  );
}

interface MediaFillProps {
  colorPipeline?: ColorPipeline;
  item: TimelineItem;
  frameOffset: number;
  fit: AspectFit;
  canvasW: number;
  canvasH: number;
  borderRadius: number;
  browserRenderer: boolean;
  onPreviewStatus?: SelectedPreviewStatusListener;
}

/** Picture only. Audio has its own tick schedule even when pictures share a decoder. */
export function MediaFill({ item, frameOffset, fit, canvasW, canvasH, borderRadius, browserRenderer, onPreviewStatus, colorPipeline }: MediaFillProps) {
  const adapter = selectEffectPreviewAdapter({ declared: !!firstGlEffect(item), texturable: item.kind === 'video' || item.kind === 'image' });
  const rect = visibleVisualFrameRect({ width: canvasW, height: canvasH }, { width: item.width ?? canvasW, height: item.height ?? canvasH }, fit);
  const style: CSSProperties = { width: '100%', height: '100%', objectFit: objectFitInsideVisualFrame(fit) };
  return <VisualClipSurface item={item} fit={fit} canvasW={canvasW} canvasH={canvasH} borderRadius={borderRadius}>
    {adapter.adapter === 'gl-effect'
      ? <ClipFx item={item} colorPipeline={colorPipeline} fit={fit === 'contain' ? 'cover' : fit} width={Math.max(1, Math.round(rect.width))}
          height={Math.max(1, Math.round(rect.height))} frameOffset={frameOffset} onPreviewStatus={onPreviewStatus} />
      : item.kind !== 'video' ? <Img src={item.src!} style={style} />
      : <RuntimeVideo browserRenderer={browserRenderer} src={item.src!} trimBefore={sourceFrameAt(item, frameOffset)}
          playbackRate={item.playbackRate ?? 1} muted volume={0} style={style} />}
  </VisualClipSurface>;
}
