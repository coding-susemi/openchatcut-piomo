import { JcsError, sha256Jcs } from '../../shared/jcs.js';
import { FX_IDS, LUT_IDS } from '../gl/fx/effects.js';
import type { PreviewAdapterMode } from '../gl/previewAdapter.js';
import { isBackgroundFillActive } from './backgroundFill.js';
import { sourceRevisionOf } from './mediaSourceRevision.js';
import type { MediaAsset, ProjectDoc, Timeline, TimelineItem } from './types.js';
import {
  ceilDiv, frameToTick, quantizeTickRange, sampleBoundary, tickToFrame, toTickString, TICKS_PER_SECOND,
  type FrameRate, type TickRange, type TickString,
} from './ticks.js';

export type SegmentKind = 'audio' | 'video';
export type SegmentColorPipeline = 'srgb-legacy' | 'linear-f32';
export type SegmentProject = ProjectDoc & { colorPipeline?: SegmentColorPipeline };
export interface SegmentOptions {
  timelineId?: string;
  previewAdapter?: PreviewAdapterMode;
}

export const Need = { None: 'None', Realtime: 'Realtime', Render: 'Render' } as const;
export type Need = typeof Need[keyof typeof Need];
export function playbackNeed(costMs: number, fps: number, native: boolean): Need {
  return costMs > (1000 / fps) * 1.5 ? Need.Render : native ? Need.None : Need.Realtime;
}

/** One paint/mix dependency. Hash only `data` and its clock: cost and editor IDs are not content. */
export interface SegmentLayer {
  data: unknown;
  costMs: number;
  native?: boolean;
  absolute?: boolean;
  uncacheable?: boolean;
}

export function pick<T extends object>(value: T, keys: readonly (keyof T)[]) {
  return Object.fromEntries(keys.filter(k => value[k] !== undefined).map(k => [k, value[k]]));
}

const builtinEffects = new Set([...FX_IDS, ...LUT_IDS]);
const printsTime = (id: string) => /(?:^|[:-])timecode$/i.test(id);
const external = (url?: string | null) => !!url && /^(?:https?:|\/\/|blob:|mediastream:)/i.test(url);
const HD = 1920 * 1080;

/** Keep picture-only edits out of sound keys and vice versa. Media identity follows
 * the bytes/relink revision, not the selected pool row or containing timeline ID. */
export function clipLayer(
  kind: SegmentKind, timeline: Timeline, item: TimelineItem, asset: MediaAsset | undefined,
  source: bigint, duration: bigint,
): SegmentLayer {
  const speed = item.playbackRate ?? 1;
  const media = {
    kind: item.kind, source: String(source), duration: String(duration), speed,
    ...(item.src ? { src: item.src, revision: sourceRevisionOf({
      src: asset?.src ?? item.src, sourceRevision: asset?.sourceRevision ?? item.sourceRevision,
      sourceContentHash: asset?.sourceContentHash ?? item.sourceContentHash,
      sourceSize: asset?.sourceSize, sourceModifiedAt: asset?.sourceModifiedAt,
    }) } : {}),
  };
  if (kind === 'audio') {
    const mix = pick(item, ['sourceSampleRateHz', 'volume', 'denoisedSrc', 'denoiseStrength']);
    return {
      data: { ...media, ...mix, volumeCurve: item.keyframes?.volume ?? null },
      costMs: item.denoisedSrc ? 1 : 0.5,
      native: speed === 1 && (item.volume ?? 1) === 1 && !item.keyframes?.volume?.length && !item.denoisedSrc,
      uncacheable: external(item.src) || external(item.denoisedSrc),
    };
  }
  const effects = (item.effects ?? []).map(fx => ({
    assetId: fx.assetId, ...pick(fx, ['overrides']), definition: timeline.fxDefs?.[fx.assetId] ?? null,
  }));
  const frameRate = (asset?.sourceTimecode ?? asset?.captureClock)?.frameRate;
  const width = item.width ?? asset?.width, height = item.height ?? asset?.height;
  const px = timeline.width * timeline.height / HD;
  const srcPx = (width ?? timeline.width) * (height ?? timeline.height) / HD;
  const backgroundFill = isBackgroundFillActive(timeline, item);
  const keyframes = pick(item.keyframes ?? {}, ['x', 'y', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity', 'borderRadius']);
  const processed = effects.length > 0 || backgroundFill || !!item.transform || !!item.filters
    || !!item.zoom || Object.keys(keyframes).length > 0;
  return {
    data: {
      ...media, ...pick(item, ['props', 'width', 'height', 'transform', 'filters', 'zoom', 'designDurationInFrames']),
      effects, keyframes, backgroundFill, ...(backgroundFill ? pick(item, ['backgroundFillStrength']) : {}),
    },
    // Work estimates at full resolution, not wall-clock measurements. The schema doesn't
    // guarantee a codec, so use the unknown-file tier (4 ms/HD frame) for video.
    costMs: (item.kind === 'video' ? 4 : 1) * srcPx + (processed ? 10 * px : 0.5)
      + effects.reduce((ms, fx) => ms + (/blur|sharpen|glow|key$/.test(fx.assetId) ? 50 : 20) * px, 0),
    native: item.kind === 'video' && !processed && speed === 1 && width === timeline.width
      && height === timeline.height && !!frameRate && frameRate.numerator / frameRate.denominator === timeline.fps,
    absolute: effects.some(fx => printsTime(fx.assetId)),
    // Arbitrary JS templates may read a clock/randomness via aliases; a regex over
    // their code cannot prove determinism. Likewise do not bless a runtime-only FX.
    uncacheable: item.kind === 'motion-graphic' || item.kind === 'gif' || item.kind === 'svg' || external(item.src) || effects.some(fx =>
      external(fx.definition?.cube) || (!builtinEffects.has(fx.assetId) && !fx.definition && !printsTime(fx.assetId))),
  };
}

/** Never issue a reusable identifier for a non-JSON layer. Crypto/runtime failures
 * are not document nondeterminism and must still propagate. */
export async function layerHash(layer: SegmentLayer): Promise<string | null> {
  if (layer.uncacheable) return null;
  try { return await sha256Jcs(layer.data); }
  catch (e) { if (e instanceof JcsError) return null; throw e; }
}

export interface RelativeLayer {
  hash: string | null;
  offset: string | null;
  clock?: string;
}
export function contentHash(settings: object, duration: bigint, layers: RelativeLayer[]): Promise<string | null> {
  return layers.some(l => l.hash === null) ? Promise.resolve(null)
    : sha256Jcs(['occ-segment-v1', settings, String(duration), layers]);
}

export type IndexRange = readonly [number, number]; // half open
export interface VideoGrid {
  kind: 'video';
  decodeFrameRange: IndexRange;
  dispFrameRange: IndexRange;
  outputFrameCount: number;
  startSubFramePhase: TickString;
  /** Extra fraction of a tick only for rates with non-integral frame periods (e.g. literal 29.97). */
  startSubFrameFraction?: string;
}
export interface AudioGrid {
  kind: 'audio';
  sampleRange: IndexRange;
  outputSampleCount: number;
  startSubSamplePhase: TickString;
}

function index(n: bigint): number {
  if (!Number.isSafeInteger(Number(n))) throw new RangeError('Output index exceeds safe integer range');
  return Number(n);
}
export function audioGrid(range: TickRange): AudioGrid {
  const s0 = sampleBoundary(range.start, 48_000), s1 = sampleBoundary(range.end, 48_000);
  return { kind: 'audio', sampleRange: [index(s0), index(s1)], outputSampleCount: index(s1 - s0),
    startSubSamplePhase: toTickString(range.start - s0 * (TICKS_PER_SECOND / 48_000n)) };
}
export function videoGrid(range: TickRange, rate: FrameRate): VideoGrid {
  const { start: f0, end: f1 } = quantizeTickRange(range, rate);
  const firstWhole = ceilDiv(range.start * rate.num, TICKS_PER_SECOND * rate.den);
  const afterWhole = tickToFrame(range.end, rate);
  const fraction = (range.start * rate.num - f0 * TICKS_PER_SECOND * rate.den) % rate.num;
  return { kind: 'video', decodeFrameRange: [index(f0), index(f1)],
    dispFrameRange: [index(firstWhole), index(afterWhole < firstWhole ? firstWhole : afterWhole)],
    ...(fraction !== 0n ? { startSubFrameFraction: `${fraction}/${rate.num}` } : {}),
    outputFrameCount: index(f1 - f0), startSubFramePhase: toTickString(range.start - frameToTick(f0, rate)) };
}

/** Placement index is deliberately absent: identical phase/count can reuse bytes at another start. */
export async function outputHashes(hash: string | null, grid: VideoGrid | AudioGrid) {
  const signature = grid.kind === 'video' ? [grid.startSubFramePhase, grid.outputFrameCount]
    : [grid.startSubSamplePhase, grid.outputSampleCount];
  if (grid.kind === 'video' && grid.startSubFrameFraction) signature.push(grid.startSubFrameFraction);
  const gridHash = await sha256Jcs(['occ-grid-v1', grid.kind, ...signature]);
  return { gridHash, cacheKey: hash === null ? null : await sha256Jcs([hash, gridHash]) };
}
