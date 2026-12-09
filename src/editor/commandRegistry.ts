import type { TranscriptWord } from '../transcript/types.js';
import type { ProjectDoc } from './projectTypes.js';
import { reduce } from './reducerTimeline.js';
import { placeTrack } from './reducerTimelineHelpers.js';
import { itemTickWindow, timingPatch } from './reducerTickTiming.js';
import { frameRateFromFps, parseTickString, type TickString } from './ticks.js';
import { introducesTrackOverlap } from './trackCollision.js';
import { timelineTrackIds, type Timeline } from './timelineTypes.js';
import type { TimelineItem } from './clipTypes.js';
import type { TrackKind } from './trackTypes.js';
import type { Action } from './reducerActions.js';
import { copyTranscriptIdentity } from '../transcript/identity.js';
import { sourceRevisionOf } from './mediaSourceRevision.js';
import { trackKind } from './timelineTypes.js';
import { framePositionToTick } from './ticks.js';
import { normalizeColorPipeline, projectColorPipeline, type ColorPipeline } from '../gl/colorPipeline.js';

type ItemTarget = { trackId: string; itemId: string };
type Fields = {
  setColorPipeline: { colorPipeline: ColorPipeline };
  add: ItemTarget & { assetId: string; startTick: TickString; durationTicks: TickString; srcInTick: TickString };
  'tl.rename': { name: string };
  'track.create': { trackId: string; kind: TrackKind };
  'track.rename': { trackId: string; name: string };
  setVolume: ItemTarget & { volume: number };
  move: ItemTarget & { startTick: TickString; toTrackId?: string };
  retime: ItemTarget & { startTick?: TickString; durationTicks?: TickString; srcInTick?: TickString; ripple?: boolean };
  duplicate: ItemTarget & { newItemId: string; startTick: TickString };
  remove: ItemTarget & { ripple?: boolean };
  setItemTranscript: ItemTarget & { generationId: string; words: readonly (TranscriptWord & { id: string })[] };
};
type Name = keyof Fields;
export type ContentCommand<K extends Name = Name> = {
  [P in K]: { type: P } & (P extends 'setColorPipeline' ? { timelineId?: never } : { timelineId: string }) & Fields[P]
}[K];

export function requireId(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${field}`);
}

export function targetTimeline(doc: ProjectDoc, id: string): Timeline {
  requireId(id, 'timelineId');
  const matches = doc.timelines.filter(t => t.id === id);
  if (matches.length !== 1) throw new Error(`Unknown or ambiguous timelineId: ${id}`);
  return matches[0]!;
}

function requireTrack(t: Timeline, id: string) {
  requireId(id, 'trackId');
  if (!timelineTrackIds(t).includes(id)) throw new Error(`Unknown trackId: ${id}`);
}

function editableItem(t: Timeline, { trackId, itemId }: ItemTarget): TimelineItem {
  requireTrack(t, trackId);
  requireId(itemId, 'itemId');
  const matches = t.items.filter(item => item.id === itemId);
  if (matches.length !== 1 || matches[0]!.track !== trackId) throw new Error(`No unique item ${itemId} on ${trackId}`);
  if (t.tracks?.[trackId]?.locked) throw new Error(`Locked track: ${trackId}`);
  return matches[0]!;
}

function replaceItem(t: Timeline, next: TimelineItem): Timeline {
  return { ...t, items: t.items.map(item => item.id === next.id ? next : item) };
}

// Only audited deterministic actions enter the old timeline reducer, never projectReduce
// (active-tab routing) or setItemTranscript (fresh random IDs). Do not persist its view.
function timelineEdit(doc: ProjectDoc, t: Timeline, action: Extract<Action, { type: 'move' | 'retime' | 'remove' }>) {
  const input = { ...t, assets: doc.assets };
  const result = reduce(input, action);
  if (result === input) throw new Error(`Rejected ${action.type}`);
  const { assets: _pool, selectedId: _primary, selectedIds: _selection, ...content } = result;
  return { ...t, ...content };
}

type Handler<K extends Name> = (doc: ProjectDoc, cmd: ContentCommand<K>) => ProjectDoc;
type Registry = { readonly [K in Name]: Handler<K> };
function onTimeline<K extends Name>(
  fn: (timeline: Timeline, cmd: ContentCommand<K>, doc: ProjectDoc) => Timeline,
): Handler<K> {
  return (doc, cmd) => {
    const before = targetTimeline(doc, cmd.timelineId ?? '');
    const after = fn(before, cmd, doc);
    return after === before ? doc : { ...doc, timelines: doc.timelines.map(t => t === before ? after : t) };
  };
}

function checkRipple(ripple: boolean | undefined) {
  if (ripple !== undefined && typeof ripple !== 'boolean') throw new Error('Invalid ripple');
}

export const commandRegistry: Registry = Object.freeze({
  setColorPipeline: (doc, cmd) => {
    const colorPipeline = normalizeColorPipeline(cmd.colorPipeline);
    return projectColorPipeline(doc) === colorPipeline ? doc : { ...doc, colorPipeline };
  },
  add: onTimeline<'add'>((t, c, doc) => {
    requireTrack(t, c.trackId);
    requireId(c.itemId, 'itemId');
    requireId(c.assetId, 'assetId');
    if (t.items.some(i => i.id === c.itemId)) throw new Error(`Duplicate itemId: ${c.itemId}`);
    if (t.tracks?.[c.trackId]?.locked) throw new Error(`Locked track: ${c.trackId}`);
    const assets = doc.assets.filter(a => a.id === c.assetId);
    const asset = assets[0];
    if (assets.length !== 1 || !asset) throw new Error(`Unknown or ambiguous assetId: ${c.assetId}`);
    const kind = asset.kind;
    if (kind !== 'audio' && kind !== 'video' && kind !== 'image' && kind !== 'gif' && kind !== 'svg') {
      throw new Error(`Not a file-backed timeline asset: ${kind}`);
    }
    if (trackKind(t, c.trackId) !== (kind === 'audio' ? 'audio' : 'video')) throw new Error('Wrong track kind');
    const rate = frameRateFromFps(t.fps);
    const source = parseTickString(c.srcInTick), duration = parseTickString(c.durationTicks);
    if ((kind === 'audio' || kind === 'video') && asset.durationInFrames > 0 &&
      source + duration > framePositionToTick(asset.durationInFrames, rate)) throw new Error('Source window exceeds asset');
    const clip: TimelineItem = { id: c.itemId, track: c.trackId, kind, name: asset.name, src: asset.src,
      sourceAssetId: asset.id, sourceRevision: sourceRevisionOf(asset), sourceContentHash: asset.sourceContentHash,
      sourceSampleRateHz: asset.sourceSampleRateHz, sourceFilename: asset.sourceFilename,
      originalFilePath: asset.originalFilePath, volume: kind === 'audio' || kind === 'video' ? 1 : undefined,
      width: asset.width, height: asset.height, ...copyTranscriptIdentity(asset),
      ...timingPatch(parseTickString(c.startTick), duration, source, rate) };
    const next = { ...t, items: [...t.items, clip] };
    if (introducesTrackOverlap(t, next)) throw new Error('Placement overlaps another item');
    return next;
  }),
  'tl.rename': onTimeline<'tl.rename'>((t, c) => {
    requireId(c.name, 'name');
    return t.name === c.name ? t : { ...t, name: c.name };
  }),
  'track.create': onTimeline<'track.create'>((t, c) => {
    requireId(c.trackId, 'trackId');
    if (timelineTrackIds(t).includes(c.trackId)) throw new Error(`Duplicate trackId: ${c.trackId}`);
    if (c.kind !== 'video' && c.kind !== 'audio' && c.kind !== 'caption') throw new Error('Invalid track kind');
    return {
      ...t, trackOrder: placeTrack(t, c.trackId, c.kind),
      tracks: { ...t.tracks, [c.trackId]: { kind: c.kind, ...(c.kind === 'caption' ? { captions: null } : {}) } },
    };
  }),
  'track.rename': onTimeline<'track.rename'>((t, c) => {
    requireTrack(t, c.trackId);
    requireId(c.name, 'name');
    const old = t.tracks?.[c.trackId];
    return old?.name === c.name ? t : { ...t, tracks: { ...t.tracks, [c.trackId]: { ...old, name: c.name } } };
  }),
  setVolume: onTimeline<'setVolume'>((t, c) => {
    const item = editableItem(t, c);
    if (!Number.isFinite(c.volume) || c.volume < 0 || c.volume > 2) throw new Error('Invalid volume (0..2)');
    return c.volume === (item.volume ?? 1) ? t : replaceItem(t, { ...item, volume: c.volume });
  }),
  move: onTimeline<'move'>((t, c, doc) => {
    const item = editableItem(t, c);
    const dest = c.toTrackId === undefined ? c.trackId : c.toTrackId;
    requireTrack(t, dest);
    const tick = parseTickString(c.startTick);
    if (item.track === dest && itemTickWindow(item, frameRateFromFps(t.fps)).start === tick) return t;
    const next = timelineEdit(doc, t, { type: 'move', id: item.id, track: dest, startTick: c.startTick });
    const moved = next.items.find(i => i.id === item.id);
    if (moved?.track !== dest || moved.startTick !== c.startTick) throw new Error('Move did not reach target');
    return next;
  }),
  retime: onTimeline<'retime'>((t, c, doc) => {
    const item = editableItem(t, c);
    checkRipple(c.ripple);
    const w = itemTickWindow(item, frameRateFromFps(t.fps));
    const fields = (['startTick', 'durationTicks', 'srcInTick'] as const).filter(key => c[key] !== undefined);
    if (!fields.length) throw new Error('Empty retime');
    const old = { startTick: w.start, durationTicks: w.duration, srcInTick: w.source };
    if (fields.every(key => parseTickString(c[key]) === old[key])) return t;
    const next = timelineEdit(doc, t, { type: 'retime', id: item.id,
      startTick: c.startTick, durationTicks: c.durationTicks, srcInTick: c.srcInTick, ripple: c.ripple });
    const changed = next.items.find(i => i.id === item.id);
    if (!fields.every(key => changed?.[key] === c[key])) throw new Error('Retime outside allowed window');
    return next;
  }),
  duplicate: onTimeline<'duplicate'>((t, c) => {
    const item = editableItem(t, c);
    requireId(c.newItemId, 'newItemId');
    if (t.items.some(i => i.id === c.newItemId)) throw new Error(`Duplicate itemId: ${c.newItemId}`);
    const rate = frameRateFromFps(t.fps), w = itemTickWindow(item, rate);
    const copy = { ...item, id: c.newItemId, ...timingPatch(parseTickString(c.startTick), w.duration, w.source, rate) };
    const next = { ...t, items: [...t.items, copy] };
    if (introducesTrackOverlap(t, next)) throw new Error('Duplicate overlaps another item');
    return next;
  }),
  remove: onTimeline<'remove'>((t, c, doc) => {
    const item = editableItem(t, c);
    checkRipple(c.ripple);
    const next = timelineEdit(doc, t, { type: 'remove', id: item.id, ripple: c.ripple });
    if (next.items.some(i => i.id === item.id)) throw new Error('Item removal rejected');
    return next;
  }),
  setItemTranscript: onTimeline<'setItemTranscript'>((t, c) => {
    const item = editableItem(t, c);
    requireId(c.generationId, 'generationId');
    if (item.transcriptGenerationId === c.generationId) throw new Error('Transcript generation already exists');
    if (!Array.isArray(c.words)) throw new Error('Missing transcript words');
    const ids = new Set<string>();
    const transcript = c.words.map(word => {
      requireId(word.id, 'word id');
      if (ids.has(word.id) || typeof word.text !== 'string' || !Number.isFinite(word.start)
        || !Number.isFinite(word.end) || word.start < 0 || word.end < word.start
        || (word.speaker != null && typeof word.speaker !== 'string')) throw new Error('Invalid transcript word');
      ids.add(word.id);
      return { ...word };
    });
    return replaceItem(t, {
      ...item, transcript, transcriptGenerationId: c.generationId, transcriptStale: false,
      ...(item.transcriptStale ? { srcInTick: '0', srcInFrame: 0 } : {}),
      deletedWordIdx: [], silenceFrames: undefined, gapCapsMs: undefined, transcriptPlayOrder: undefined,
      cutPadFrames: undefined, variants: undefined,
    });
  }),
});

export function applyContent<K extends Name>(doc: ProjectDoc, cmd: ContentCommand<K>): ProjectDoc {
  const type: K = cmd.type;
  if (!Object.hasOwn(commandRegistry, type)) throw new Error(`Unknown command: ${type}`);
  return commandRegistry[type](doc, cmd);
}
