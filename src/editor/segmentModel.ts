import { buildCaptionPages, type CaptionPageIdentity } from '../captions/captionPages.js';
import { LINGER_MS, type CaptionsData } from '../captions/types.js';
import { previewTextEditFields } from '../components/preview/previewTextEdit.js';
import { selectTransitionPreviewAdapter, type PreviewAdapterMode } from '../gl/previewAdapter.js';
import { itemEditOpts, keptTickSegments } from '../transcript/edit.js';
import { hasOperationalTranscript } from '../transcript/types.js';
import { isBackgroundFillActive } from './backgroundFill.js';
import { timelineItemAssetId } from './mediaAssetUsage.js';
import { itemTickWindow } from './reducerTickTiming.js';
import { resolveTimelineRenderPlan } from './sequenceGraph.js';
import {
  audioGrid, clipLayer, contentHash, layerHash, Need, outputHashes, pick, playbackNeed, videoGrid,
  type AudioGrid, type SegmentKind, type SegmentLayer, type SegmentOptions, type SegmentProject, type VideoGrid,
} from './segmentHash.js';
import {
  ceilDiv, compareTicks, floorDiv, framePositionToTick, frameRateFromFps, frameToTick, legacyNumberRatio,
  quantizeTickRange, toTickString, TICKS_PER_SECOND, type FrameRate, type TickRange,
} from './ticks.js';
import { continuousVideoAudioGroups, legacyVisualVideoGroups, shareableVisualItem } from './transitionAudio.js';
import {
  captionOverlayVisible, captionTrackEntries, isAudioTransition, timelineTrackIds, trackKind,
  type MediaAsset, type Timeline, type TimelineItem,
} from './types.js';

export { Need, playbackNeed };
export type { SegmentOptions, SegmentProject };
interface Segment {
  startTick: string;
  endTick: string;
  clipIds: string[];
  contentHash: string | null;
  gridHash: string;
  cacheKey: string | null;
  cacheable: boolean;
  need: Need;
  costMs: number;
}
export type VideoSegment = Segment & VideoGrid;
export type AudioSegment = Segment & AudioGrid;
export interface TimelineSegments { video: VideoSegment[]; audio: AudioSegment[] }

const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;
type Piece = TickRange & Pick<Segment, 'contentHash' | 'clipIds' | 'need' | 'costMs'>;
type Window = ReturnType<typeof itemTickWindow>;
interface Placed { item: TimelineItem; w: Window; visible: TickRange; audible: boolean; picture: boolean }
interface Span extends TickRange {
  layer: SegmentLayer;
  origin: bigint | null;
  itemId?: string;
  targets?: string[];
}

/** Sweep structural edges, not frames or samples. Only active layers enter the key. */
class Layers {
  readonly spans: Span[] = [];
  readonly cuts = new Set<bigint>();
  readonly end: bigint;
  constructor(end: bigint) { this.end = end; }
  cut(t: bigint) { if (t >= 0n && t <= this.end) this.cuts.add(t); }
  add(start: bigint, end: bigint, layer: SegmentLayer, origin: bigint | null, itemId?: string, targets?: string[]) {
    start = max(0n, start); end = min(this.end, end);
    if (end <= start) return;
    this.spans.push({ start, end, layer, origin, itemId, targets });
    this.cut(start); this.cut(end);
  }
  async slice(settings: object, fps: number): Promise<Piece[]> {
    const events = new Map<bigint, number[]>();
    const event = (t: bigint, id: number) => {
      const at = events.get(t);
      if (at) at.push(id); else events.set(t, [id]);
    };
    this.spans.forEach((s, i) => { event(s.start, i); event(s.end, ~i); });
    const hashes = await Promise.all(this.spans.map(s => layerHash(s.layer)));
    const cuts = [...this.cuts].sort(compareTicks), active = new Set<number>(), pieces: Piece[] = [];
    for (let c = 0; c + 1 < cuts.length; c++) {
      const start = cuts[c], end = cuts[c + 1];
      for (const i of events.get(start) ?? []) { if (i < 0) active.delete(~i); else active.add(i); }
      if (!active.size) continue;
      const order = [...active].sort((a, b) => a - b);
      const ids = order.flatMap(i => this.spans[i].itemId ?? []);
      const layers = order.map(i => {
        const { origin, targets, layer } = this.spans[i];
        return { hash: hashes[i], offset: origin === null ? null : String(start - origin),
          ...(layer.absolute ? { clock: String(start) } : {}),
          ...(targets ? { targets: targets.map(id => ids.indexOf(id)) } : {}) };
      });
      const costMs = order.reduce((sum, i) => sum + this.spans[i].layer.costMs, 0);
      pieces.push({ start, end, clipIds: [...new Set(ids)], costMs,
        need: playbackNeed(costMs, fps, order.length === 1 && !!this.spans[order[0]].layer.native),
        contentHash: await contentHash(settings, end - start, layers) });
    }
    return pieces;
  }
}

function msTick(ms: number) {
  const { num, den } = legacyNumberRatio(ms);
  return floorDiv(2n * num * TICKS_PER_SECOND + 1000n * den, 2000n * den);
}

function captionLayers(dst: Layers, timeline: Timeline, captions: CaptionsData) {
  const lanes = new Map<string, CaptionPageIdentity[]>();
  for (const p of buildCaptionPages(captions, timeline.items, timeline.fps)) {
    const lane = lanes.get(p.laneId);
    if (lane) lane.push(p); else lanes.set(p.laneId, [p]);
  }
  const appearance = pick(captions, ['template', 'motionPreset', 'layout', 'styleOverride', 'layoutPolicy']);
  for (const lane of lanes.values()) {
    for (const [i, { page, laneOrder, entry, manual }] of lane.entries()) {
      const start = msTick(page.start);
      const end = msTick(manual ? page.end : lane[i + 1]?.page.start ?? page.end + LINGER_MS);
      const words = page.words.map(w => {
        const a = msTick(w.start), b = msTick(w.end);
        dst.cut(a); dst.cut(b);
        return [w.text, String(a - start), String(b - start)];
      });
      const placement = entry && pick(entry, ['anchor', 'slotId', 'priority', 'offsetXRatio', 'offsetYRatio', 'scale',
        'rotation', 'opacity', 'style']);
      dst.add(start, end, { data: ['caption', appearance, laneOrder, placement ?? null, words], costMs: 1.5 }, start);
    }
  }
  // Multi-lane captions do not paint the single-stream bilingual overlay.
  const single = lanes.get('single');
  if (!captions.sourceEntries?.length && captions.bilingual && single?.length) {
    const first = msTick(single[0].page.start), last = msTick(single.at(-1)!.page.end + LINGER_MS);
    const cues = captions.translation ?? [];
    cues.forEach((cue, i) => {
      const a = msTick(cue.start), b = msTick(cues[i + 1]?.start ?? cue.end + LINGER_MS);
      dst.add(max(first, a), min(last, b), { data: ['translation', cue.text], costMs: 0.5 }, null);
    });
  }
}

function fades(dst: Layers, p: Placed, rate: FrameRate, frames: number, side: 'in' | 'out', type: string, enabled = true) {
  if (!(frames > 0)) return;
  const len = framePositionToTick(frames, rate);
  const origin = side === 'in' ? p.w.start : p.w.end - len;
  const start = max(p.w.start, origin), end = min(p.w.end, origin + len);
  // Retain inert edges while disabled: enabling/disabling a fade doesn't evict
  // the dry part on either side merely by merging it with a changed segment.
  dst.cut(start); dst.cut(end);
  if (enabled) dst.add(start, end, { data: [type, side, String(len)], costMs: 0.2 }, origin, undefined, [p.item.id]);
}

function transitions(dst: Layers, timeline: Timeline, kind: SegmentKind, byId: Map<string, Placed>,
  rate: FrameRate, mode: PreviewAdapterMode) {
  const texturable = (p: Placed) => p.item.kind === 'video' || p.item.kind === 'image';
  for (const t of timeline.transitions ?? []) {
    const out = byId.get(t.outgoingItemId), inc = byId.get(t.incomingItemId);
    const enabled = t.enabled !== false;
    if (isAudioTransition(t.type)) {
      if (kind === 'audio') {
        if (out?.audible) fades(dst, out, rate, Math.max(1, t.durationInFrames), 'out', t.type, enabled);
        if (inc?.audible) fades(dst, inc, rate, Math.max(1, t.durationInFrames), 'in', t.type, enabled);
      }
    } else if (kind === 'video' && out?.picture && inc?.picture && t.durationInFrames > 0) {
      const start = inc.w.start - framePositionToTick(Math.floor(t.durationInFrames / 2), rate);
      const end = start + framePositionToTick(t.durationInFrames, rate);
      dst.cut(start); dst.cut(end);
      if (!enabled) continue;
      inc.visible = { start: min(start, inc.visible.start), end: inc.visible.end };
      out.visible = { start: out.visible.start, end: max(end, out.visible.end) };
      const { adapter } = selectTransitionPreviewAdapter({ mode, selected: false, type: t.type,
        texturable: texturable(inc) && texturable(out), hasShader: t.type !== 'custom-shader' || !!t.customFrag });
      // These GL transitions receive absolute sequence time in their uniforms.
      const absolute = adapter === 'gl-transition' && (t.type === 'organic-dissolve' || t.type === 'glitch-cut');
      dst.add(start, end, { data: ['transition', adapter, pick(t,
        ['type', 'direction', 'durationInFrames', 'customFrag', 'customUniforms'])], absolute,
      costMs: t.type === 'cross-dissolve' || t.type === 'dip-to-black' ? 1 : 12 * timeline.width * timeline.height / 2073600 },
      start, undefined, [out.item.id, inc.item.id]);
    }
  }
}

interface Composition { end: bigint; pieces: Piece[] }
function nestedLayers(dst: Layers, child: Composition, p: Placed, base: SegmentLayer, kind: SegmentKind, rate: FrameRate) {
  const { item, w } = p;
  const speed = legacyNumberRatio(item.playbackRate ?? 1);
  if (speed.num <= 0n) throw new RangeError('Invalid nested playback rate');
  // First parent tick whose source position reaches each child cut, even for
  // a fractional speed or a trimmed head. Never round-trip through a frame.
  const project = (t: bigint) => w.start + ceilDiv((t - w.source) * speed.den, speed.num);
  const window = kind === 'video' ? p.visible : w;
  for (const piece of child.pieces) {
    const start = max(window.start, project(piece.start)), end = min(window.end, project(piece.end));
    if (end <= start) continue;
    const data = ['nested', base.data, piece.contentHash, String(piece.start - w.source)];
    dst.add(start, end, { data, uncacheable: piece.contentHash === null || base.uncacheable,
      costMs: base.costMs + piece.costMs, absolute: base.absolute }, w.start, item.id);
    if (kind === 'video') {
      // A parent retime can stretch a split child frame into a whole parent
      // frame. The child has no single cached owner there either.
      const { decodeFrameRange: [a, b], dispFrameRange: [lo, hi] } = videoGrid(piece, rate);
      const live = (from: number, to: number) => dst.add(max(start, project(frameToTick(BigInt(from), rate))),
        min(end, project(frameToTick(BigInt(to), rate))), { data: null, uncacheable: true, costMs: 0 }, null);
      if (a < lo) live(a, lo);
      if (hi < b) live(hi, b);
    }
  }
  // NestedSequenceLayer clamps past the child's end to its last frame; a
  // clipped live tail is safer than calling an out-of-source frame silence.
  const held = { data: null, uncacheable: true, costMs: base.costMs };
  dst.add(window.start, min(window.end, project(0n)), held, null, item.id);
  dst.add(max(window.start, project(child.end)), window.end, held, null, item.id);
}

/** Preserve the first decoder's clock in a shared run. Removing/editing its head
 * can affect later members even when their own item fields haven't changed. */
function sharedHeads(timeline: Timeline, placed: Placed[], kind: SegmentKind) {
  const heads = new Map<string, TimelineItem>();
  const items = placed.filter(p => p.picture).map(p => p.item);
  if (kind === 'audio') {
    for (const group of continuousVideoAudioGroups(items, timeline.transitions, timeline.fps))
      for (const it of group) heads.set(it.id, group[0]);
  } else {
    const extended = new Set(placed.filter(p => p.visible.start !== p.w.start || p.visible.end !== p.w.end).map(p => p.item.id));
    for (const group of legacyVisualVideoGroups(items, timeline.transitions)) {
      let run: TimelineItem[] = [];
      const flush = () => { if (run.length > 1) for (const it of run) heads.set(it.id, run[0]); run = []; };
      for (const it of group) {
        if (shareableVisualItem({ item: it, hasGlEffect: !!it.effects?.length, hasBackgroundFill: isBackgroundFillActive(timeline, it),
          hasExtendBefore: extended.has(it.id), hasExtendAfter: false, hasEntrance: false })) run.push(it);
        else flush();
      }
      flush();
    }
  }
  return heads;
}

function audioRuns(p: Placed, timeline: Timeline, asset: MediaAsset | undefined, rate: FrameRate) {
  const { item, w } = p;
  if (item.kind !== 'audio' || !hasOperationalTranscript(item)) return [];
  const deleted = new Set(item.deletedWordIdx ?? []);
  const limit = asset && asset.durationInFrames > 0 ? framePositionToTick(asset.durationInFrames, rate) : null;
  const kept = keptTickSegments(item.transcript, deleted, timeline.fps, itemEditOpts(item), w.start, w.source, w.source + w.duration)
    .filter(seg => limit === null || seg.source < limit);
  return deleted.size || kept.reduce((sum, s) => sum + s.duration, 0n) * 2n >= w.duration ? kept : [];
}

async function composition(doc: SegmentProject, timeline: Timeline, kind: SegmentKind, mode: PreviewAdapterMode,
  childOf: (id: string) => Promise<Composition>): Promise<Composition> {
  const rate = frameRateFromFps(timeline.fps), tracks = timelineTrackIds(timeline);
  const captionsOff = !captionOverlayVisible(timeline);
  const placed: Placed[] = timeline.items.map(item => {
    const w = itemTickWindow(item, rate), track = timeline.tracks?.[item.track];
    const picture = !track?.hidden && trackKind(timeline, item.track) === 'video' && item.kind !== 'audio'
      && !(captionsOff && previewTextEditFields(item));
    const audible = !track?.hidden && !track?.muted && ((!!item.src && (item.kind === 'audio'
      || (picture && item.kind === 'video'))) || (picture && item.kind === 'sequence'));
    return { item, w, visible: w, picture, audible };
  }).sort((a, b) => tracks.indexOf(b.item.track) - tracks.indexOf(a.item.track) || compareTicks(a.w.start, b.w.start));
  const maxTick = placed.reduce((t, p) => max(t, p.w.end), 0n);
  const end = frameToTick(max(BigInt(Math.ceil(timeline.fps)), quantizeTickRange({ start: 0n, end: maxTick }, rate).end), rate);
  const dst = new Layers(end), byId = new Map(placed.map(p => [p.item.id, p]));
  transitions(dst, timeline, kind, byId, rate, mode);
  const heads = sharedHeads(timeline, placed, kind);
  // Shared visuals are painted before the individually scheduled visual clips.
  if (kind === 'video') placed.sort((a, b) => Number(heads.has(b.item.id)) - Number(heads.has(a.item.id)));
  const anchors = placed.filter(({ item }) => timeline.tracks?.[item.track]?.role === 'anchor' && item.src
    && !timeline.tracks[item.track]?.hidden && !timeline.tracks[item.track]?.muted);
  for (const p of placed) {
    const { item, w } = p;
    if (kind === 'video' ? !p.picture : !p.audible) continue;
    dst.cut(w.start); dst.cut(w.end);
    const assetId = timelineItemAssetId(item, doc.assets);
    const asset = assetId ? doc.assets.find(a => a.id === assetId) : undefined;
    const base = clipLayer(kind, timeline, item, asset, w.source, w.duration);
    const head = heads.get(item.id);
    if (head) {
      const hw = byId.get(head.id)!.w;
      base.data = [base.data, 'shared', String(w.start - hw.start), String(hw.source), head.playbackRate ?? 1];
    }
    if (item.kind === 'sequence') {
      await childOf(item.timelineId!).then(child => nestedLayers(dst, child, p, base, kind, rate));
    } else {
      const runs = kind === 'audio' ? audioRuns(p, timeline, asset, rate) : [];
      if (runs.length) {
        for (const s of runs) dst.add(s.start, s.start + s.duration, { ...base, native: false,
          data: ['speech', base.data, String(s.source), String(s.start - w.start)] }, s.start, item.id);
      } else {
        const range = kind === 'video' ? p.visible : w;
        dst.add(range.start, range.end, base, w.start, item.id);
      }
    }
    fades(dst, p, rate, item.fadeInFrames ?? 0, 'in', 'clip-fade');
    fades(dst, p, rate, item.fadeOutFrames ?? 0, 'out', 'clip-fade');
    const track = timeline.tracks?.[item.track];
    if (kind === 'audio' && track?.role === 'follower') for (const a of anchors) {
      dst.add(max(w.start, a.w.start), min(w.end, a.w.end),
        { data: ['duck', track.audioRouting?.duckDepthDb ?? -12], costMs: 0 }, null, undefined, [item.id]);
    }
  }
  if (kind === 'video') {
    for (const { captions } of captionTrackEntries(timeline)) if (captions?.enabled) captionLayers(dst, timeline, captions);
    // The v8 watermark is global (not an item): its only edges are the composition endpoints.
    if (timeline.watermark?.enabled && timeline.watermark.text)
      dst.add(0n, end, { data: ['watermark', timeline.watermark], costMs: 1 }, null);
  }
  const settings = { kind, fps: timeline.fps, colorPipeline: doc.colorPipeline ?? 'srgb-legacy', previewAdapter: mode,
    ...(kind === 'video' ? { width: timeline.width, height: timeline.height, fit: timeline.fit ?? 'contain' } : { sampleRate: 48_000 }) };
  return { end, pieces: await dst.slice(settings, timeline.fps) };
}

async function finish<G extends AudioGrid | VideoGrid>(piece: Piece, grid: G): Promise<Segment & G> {
  const { start, end, ...rest } = piece;
  const segment: Segment = { ...rest, ...await outputHashes(rest.contentHash, grid), cacheable: rest.contentHash !== null,
    startTick: toTickString(start), endTick: toTickString(end) };
  return { ...segment, ...grid };
}

/** JSON-safe output. Gaps produce no bar. In a split output frame, Player must
 * render live; never resolve display ownership via overlapping decode ranges. */
export async function buildTimelineSegments(doc: SegmentProject, options: SegmentOptions = {}): Promise<TimelineSegments> {
  const id = options.timelineId ?? doc.activeTimelineId;
  resolveTimelineRenderPlan(doc, id); // same missing-reference, cycle, FPS and expansion guards as Player
  const timelines = new Map(doc.timelines.map(t => [t.id, t]));
  const build = (kind: SegmentKind) => {
    const memo = new Map<string, Promise<Composition>>();
    const visit = (key: string): Promise<Composition> => {
      let plan = memo.get(key);
      if (!plan) { plan = composition(doc, timelines.get(key)!, kind, options.previewAdapter ?? 'render', visit); memo.set(key, plan); }
      return plan;
    };
    return visit(id);
  };
  const [v, a] = await Promise.all([build('video'), build('audio')]);
  const rate = frameRateFromFps(timelines.get(id)!.fps);
  return { video: await Promise.all(v.pieces.map(p => finish(p, videoGrid(p, rate)))),
    audio: await Promise.all(a.pieces.map(p => finish(p, audioGrid(p)))) };
}

/** null is the single live owner (gap, uncacheable content, or split boundary). */
export function displayOwnerAt(video: readonly VideoSegment[], frame: number): VideoSegment | null {
  let lo = 0, hi = video.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (video[mid].dispFrameRange[1] <= frame) lo = mid + 1; else hi = mid;
  }
  const owner = video[lo];
  return owner?.cacheable && owner.dispFrameRange[0] <= frame ? owner : null;
}
