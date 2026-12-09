import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { AbsoluteFill, cancelRender, continueRender, delayRender, getRemotionEnvironment, Sequence, useCurrentFrame, useVideoConfig } from 'remotion';
import type { AspectFit, GlslTransitionType, KeyframeProp, TimelineItem, TimelineState, TransitionDirection } from './types';
import { createGlRuntime, type RasterLayer } from '../gl/runtime';
import { sourceSize } from '../gl/capturedFrame';
import { effectiveColorPipeline } from '../gl/colorPipeline';
import { flexCropRect } from './flexCrop';
import { renderedVisualFrameRect } from './visualFrameGeometry';
import { sampleKeyframes } from './keyframes';
import { glEffects } from '../gl/clipEffects';
import { cubeSettled, ensureCube } from '../gl/fx/cube';
import { buildEffectShaderFrame, buildTransitionShaderFrame } from '../gl/shaderFrame';
import { GLSL_TRANSITIONS } from '../gl/transitions';
import { backgroundFillAppearanceFor, backgroundFillFilter, isBackgroundFillActive } from './backgroundFill';
import { LinearRasterSource } from './TimelineMediaLayer';
import { zoomAt } from './zoom';
import { appearanceAt } from './clipFade';

export type LinearRasterRun = readonly TimelineItem[];
export type RasterWindow = {
  key: string; type: GlslTransitionType | 'custom-shader'; direction: TransitionDirection;
  outgoing: TimelineItem; incoming: TimelineItem; from: number; L: number; trimOut: number; trimIn: number;
  customFrag?: string; customUniforms?: Record<string, number>;
};
type Sources = Map<string, () => CanvasImageSource | null>;

function stageRaster(ctx: CanvasRenderingContext2D, item: TimelineItem, source: CanvasImageSource | null,
  frame: number, fit: AspectFit) {
  const { width, height } = ctx.canvas;
  const tr = item.transform;
  const k = (key: KeyframeProp, def: number) => {
    const keys = item.keyframes?.[key];
    return keys?.length ? sampleKeyframes(keys, frame) : def;
  };
  const t = appearanceAt(item, frame, false, ctx.canvas);
  ctx.clearRect(0, 0, width, height);
  ctx.save();
  try {
    ctx.translate(width * (0.5 + k('x', tr?.x ?? 0) / 100), height * (0.5 + k('y', tr?.y ?? 0) / 100));
    ctx.rotate(k('rotation', tr?.rotation ?? 0) * Math.PI / 180);
    const scale = k('scale', tr?.scale ?? 1);
    ctx.scale(k('scaleX', tr?.scaleX ?? scale), k('scaleY', tr?.scaleY ?? scale));
    ctx.translate(-width / 2, -height / 2);
    const crop = flexCropRect(tr?.crop, width, height);
    ctx.beginPath(); ctx.rect(crop.x, crop.y, crop.width, crop.height); ctx.clip();
    if (item.zoom) {
      const z = zoomAt(item.zoom, frame, item.durationInFrames), x = z.focalX * width, y = z.focalY * height;
      ctx.translate(x, y); ctx.scale(z.magnification, z.magnification); ctx.translate(-x, -y);
    }
    const size = source ? sourceSize(source) : ctx.canvas;
    const rect = renderedVisualFrameRect(ctx.canvas, { width: item.width ?? size.width, height: item.height ?? size.height }, fit);
    ctx.filter = String(t.foregroundStyle.filter ?? 'none');
    if (t.borderRadius > 0) {
      ctx.beginPath(); ctx.roundRect(rect.x, rect.y, rect.width, rect.height, t.borderRadius); ctx.clip();
    }
    if (source) ctx.drawImage(source, rect.x, rect.y, rect.width, rect.height);
    else { ctx.fillStyle = String(item.props?.color ?? '#1a1a1a'); ctx.fillRect(rect.x, rect.y, rect.width, rect.height); }
  } finally { ctx.restore(); }
  return t.opacity;
}

/** A run describes one decoder lifetime; the active member supplies appearance
 * and the first member supplies the shared source clock. Layers stay in painter order. */
export function LinearRasterStack({ runs, fit, windows, state }: {
  runs: LinearRasterRun[]; fit: AspectFit; windows: RasterWindow[]; state: TimelineState;
}) {
  const frame = useCurrentFrame(), { width, height, fps } = useVideoConfig();
  const sources = useMemo<Sources>(() => new Map(), []);
  const canvas = useRef<HTMLCanvasElement>(null);
  const runtime = useRef<ReturnType<typeof createGlRuntime> | null>(null);
  const buffers = useMemo(() => new Map<string, HTMLCanvasElement>(), []);
  const active = windows.filter(w => w.from <= frame && frame < w.from + w.L);
  const visible = runs.flatMap<{ item: TimelineItem; first: TimelineItem; from: number; duration: number;
    window?: RasterWindow; trim?: number }>(run => {
    const window = active.find(w => run.includes(w.outgoing) || run.includes(w.incoming));
    if (window) return [{ item: run[0], first: run[0], from: window.from, duration: window.L, window,
      trim: run[0] === window.outgoing ? window.trimOut : window.trimIn }];
    const item = run.find(i => i.startFrame <= frame && frame < i.startFrame + i.durationInFrames);
    const end = run[run.length - 1];
    return item ? [{ item, first: run[0], from: run[0].startFrame, duration: end.startFrame + end.durationInFrames - run[0].startFrame,
      window: undefined, trim: undefined }] : [];
  });
  useLayoutEffect(() => () => { runtime.current?.dispose(); runtime.current = null; buffers.clear(); }, [width, height, buffers]);
  useLayoutEffect(() => {
    const handle = getRemotionEnvironment().isRendering ? delayRender('Linear raster inputs') : null;
    let raf = 0, finished = false;
    const finish = () => { if (!finished && handle !== null) continueRender(handle); finished = true; };
    const draw = () => {
      try {
        const layers: RasterLayer[] = [];
        const prepared = new Map<TimelineItem, RasterLayer>();
        const backgrounds = new Map<TimelineItem, RasterLayer>();
        const used = new Set<string>();
        const staging = (key: string) => {
          used.add(key);
          let stage = buffers.get(key);
          if (!stage) {
            stage = document.createElement('canvas'); stage.width = width; stage.height = height; buffers.set(key, stage);
          }
          const ctx = stage.getContext('2d');
          if (!ctx) throw Error('Cannot stage raster layer');
          return ctx;
        };
        for (const { item, first } of visible) {
          const src = sources.get(first.id)?.() ?? null;
          if (!src && item.kind !== 'solid') { raf = requestAnimationFrame(draw); return; }
          const effects = glEffects(item);
          for (const {def} of effects) if (def.cube && !cubeSettled(def.cube)) {
            void ensureCube(def.cube); raf = requestAnimationFrame(draw); return;
          }
          const local = frame - item.startFrame;
          const passes = buildEffectShaderFrame(effects.map(({fx,def}) => ({def,overrides:fx.overrides})), local, fps).passes;
          const fill = isBackgroundFillActive(state, item);
          const ctx = staging(first.id);
          const opacity = stageRaster(ctx, item, src, local, fill ? 'contain' : fit);
          prepared.set(item, { source: ctx.canvas, opacity, passes });
          if (fill && src) {
            const bg = staging(first.id + ':bg'), a = backgroundFillAppearanceFor(item, width, height);
            const rect = renderedVisualFrameRect(bg.canvas, sourceSize(src), 'cover');
            const w = rect.width * a.overscanScale, h = rect.height * a.overscanScale;
            bg.clearRect(0, 0, width, height); bg.save(); bg.filter = backgroundFillFilter(a, item.filters);
            bg.drawImage(src, (width - w) / 2, (height - h) / 2, w, h); bg.restore();
            backgrounds.set(item, { source: bg.canvas, opacity, passes });
          }
        }
        for (const {item, window} of visible) {
          const input = prepared.get(item)!;
          if (!window) {
            const bg = backgrounds.get(item); if (bg) layers.push(bg);
            layers.push(input); continue;
          }
          if (item !== window.incoming) continue;
          const def = window.type === 'custom-shader' ? { frag: window.customFrag!, uniforms: () => window.customUniforms ?? {} }
            : GLSL_TRANSITIONS[window.type];
          const tr = buildTransitionShaderFrame(def, { width, height, fps, durationInFrames: window.L, windowStartFrame: window.from,
            sequenceFrame: frame - window.from, direction: window.direction });
          layers.push({ ...prepared.get(window.outgoing)!, transition: { ...tr, incoming: input } });
        }
        for (const key of buffers.keys()) if (!used.has(key)) buffers.delete(key);
        runtime.current ??= createGlRuntime(canvas.current!, { colorPipeline: effectiveColorPipeline('linear-f32') });
        runtime.current.renderLayers(layers);
        finish();
      } catch (error) { finish(); cancelRender(error instanceof Error ? error : Error(String(error))); }
    };
    draw();
    return () => { cancelAnimationFrame(raf); finish(); };
  }, [visible, width, height, fps, fit, buffers, frame, sources, state]);
  return <AbsoluteFill>
    {visible.map(({ first, from, duration, trim }) => first.kind !== 'solid' &&
      <Sequence key={first.id} from={from} durationInFrames={duration}>
        <LinearRasterSource item={first} sources={sources} trimBefore={trim} />
      </Sequence>)}
    <canvas ref={canvas} width={width} height={height} style={{ position: 'absolute', inset: 0 }} />
  </AbsoluteFill>;
}

export function ClipWrapper({ item, frameOffset = 0, hiddenByCaptions = false, children }: {
  item: TimelineItem;
  frameOffset?: number;
  hiddenByCaptions?: boolean;
  children: (borderRadius: number) => ReactNode;
}) {
  const frame = useCurrentFrame() + frameOffset;
  const { width, height } = useVideoConfig();
  const appearance = appearanceAt(item, frame, hiddenByCaptions, { width, height });
  let foreground = children(appearance.borderRadius);
  if (item.zoom) {
    const zoom = zoomAt(item.zoom, frame, item.durationInFrames);
    foreground = (
      <AbsoluteFill style={{ transform: `scale(${zoom.magnification})`, transformOrigin: `${zoom.focalX * 100}% ${zoom.focalY * 100}%` }}>
        {foreground}
      </AbsoluteFill>
    );
  }
  const { clipPath, ...rest } = appearance.foregroundStyle;
  return (
    <AbsoluteFill
      style={{
        opacity: appearance.opacity,
        ...rest,
        clipPath,
      }}
    >
      {foreground}
    </AbsoluteFill>
  );
}
