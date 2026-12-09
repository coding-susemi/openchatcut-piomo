import type { MediaAsset, MediaAssetRelinkPatch, TimelineItem, TimelineState, TrackId, TrackKind } from './types';
import { defaultTrackId, timelineTrackIds, trackKind } from './types';
import { sourceFramesToTimelineFrames, timelineFramesToSourceFrames } from './sourceLimit';
import { editedFrames, itemEditOpts, keptTickSegments } from '../transcript/edit';
import { hasOperationalTranscript } from '../transcript/types';
import type { CaptionsData } from '../captions/types';
import type { Action } from './reducerActions';
import { floorDiv, framePositionToTick, frameRateFromFps, legacyNumberRatio, parseTickString } from './ticks';
import { itemTickWindow, timingPatch } from './reducerTickTiming';

const TRACK_KIND_ORDER: readonly TrackKind[] = ['caption', 'video', 'audio'];

export function placeTrack(s: TimelineState, track: TrackId, kind: TrackKind, order?: number): TrackId[] {
  const groups = Object.fromEntries(TRACK_KIND_ORDER.map((entry) => [
    entry,
    timelineTrackIds(s).filter((id) => id !== track && trackKind(s, id) === entry),
  ])) as Record<TrackKind, TrackId[]>;
  const lane = groups[kind];
  const sourceOrder = Math.max(0, Math.min(order ?? lane.length, lane.length));
  lane.splice(kind === 'video' ? lane.length - sourceOrder : sourceOrder, 0, track);
  return TRACK_KIND_ORDER.flatMap((entry) => groups[entry]);
}

export function withTrackCaptions(s: TimelineState, captions: CaptionsData | null, track?: TrackId): TimelineState {
  const target = track ?? defaultTrackId(s, 'caption');
  if (!target) return { ...s, captions };
  const current = s.tracks?.[target] ?? { kind: 'caption' as const };
  const next = { ...s, tracks: { ...s.tracks, [target]: { ...current, captions } } };
  return target === defaultTrackId(s, 'caption') ? { ...next, captions } : next;
}

export const EMPTY_CURVE = { version: 1, timebase: 'effect-frame', coordinateSpace: 'composition-normalized', keyframes: [] } as const;

/** True when the item sits on a locked track; modifications must no-op. */
export const lockedItem = (s: TimelineState, id: string): boolean =>
  s.items.some((it) => it.id === id && s.tracks?.[it.track]?.locked);

export type RelinkableTimelineItem = TimelineItem & Pick<MediaAssetRelinkPatch, 'sourceSize' | 'sourceModifiedAt'> & {
  sourceTimecode?: MediaAsset['sourceTimecode'];
  captureClock?: MediaAsset['captureClock'];
};

export function isRelinkableMediaKind(
  kind: TimelineItem['kind'],
): kind is Extract<MediaAsset['kind'], TimelineItem['kind']> {
  return kind === 'video'
    || kind === 'image'
    || kind === 'audio'
    || kind === 'motion-graphic'
    || kind === 'gif'
    || kind === 'svg';
}

/**
 * Preserve the authored timeline slot and source window whenever the new file
 * contains that window. A shorter source may only move the source window left
 * or shorten the clip; it must never grow the timeline slot.
 */
export function relinkTiming(
  item: TimelineItem,
  replacementDurationInFrames: number | undefined,
  replacementKind: MediaAsset['kind'],
): Pick<TimelineItem, 'durationInFrames' | 'srcInFrame'> | null {
  if (replacementDurationInFrames === undefined) {
    return { durationInFrames: item.durationInFrames, srcInFrame: item.srcInFrame };
  }
  if (!Number.isFinite(replacementDurationInFrames) || replacementDurationInFrames < 1) return null;
  if (replacementKind !== 'video' && replacementKind !== 'audio') {
    return { durationInFrames: item.durationInFrames, srcInFrame: item.srcInFrame };
  }

  const sourceDuration = Math.max(1, Math.floor(replacementDurationInFrames));
  const sourceStart = Math.max(0, item.srcInFrame ?? 0);
  const authoredSourceLength = timelineFramesToSourceFrames(item, item.durationInFrames);
  if (sourceStart + authoredSourceLength <= sourceDuration) {
    return { durationInFrames: item.durationInFrames, srcInFrame: item.srcInFrame };
  }
  if (authoredSourceLength <= sourceDuration) {
    const srcInFrame = Math.max(0, Math.floor(sourceDuration - authoredSourceLength));
    return {
      durationInFrames: item.durationInFrames,
      srcInFrame: item.srcInFrame === undefined && srcInFrame === 0 ? undefined : srcInFrame,
    };
  }
  return {
    durationInFrames: Math.min(
      item.durationInFrames,
      Math.max(1, Math.floor(sourceFramesToTimelineFrames(item, sourceDuration))),
    ),
    srcInFrame: item.srcInFrame === undefined ? undefined : 0,
  };
}

// recompute a transcript-edited clip's duration under its current edit state


export function editedDuration(it: TimelineItem, deleted: Set<number>, fps: number): number {
  if (!hasOperationalTranscript(it)) return it.durationInFrames;
  // ONLY a word-driven audio clip renders its EDITED WORD STREAM (AudioClip segments,
  // keptSegments). For it, duration = remaining edited stream after the left trim.
  // The left trim is retained after word deletion/silencing; the right trim is reset to "all remaining".
  //
  // Everything else (video above all) renders the source CONTINUOUSLY:
  // TimelineMediaLayer unmounts the segmented AudioClip and plays one RuntimeVideo with
  // trimBefore = sourceFrameAt(item, frame). Its word stream is NOT its render, so re-deriving
  // durationInFrames from the words trims the TAIL OF THE PICTURE (and its embedded audio)
  // instead of the edited word's span, and nothing ripples. Word ops there only rewrite the
  // transcript/caption bookkeeping (srcInFrame is media-frame semantics and never enters the
  // word-flow window). No legit video edit shrinks footage from a word op: silence compression
  // and deletions are audio-domain only, and video audio is never segmented.
  if (it.kind !== 'audio') return it.durationInFrames;
  return Math.max(1, editedFrames(it.transcript!, deleted, fps, itemEditOpts(it)) - (it.srcInFrame ?? 0));
}

/**
 * Starting from `fromFrame`, collect the following same-track connected chain
 * until the first gap. Legacy overlapping clips still count as connected so
 * ripple edits can safely repair old project data.
 */
export function contiguousFollowers(
  items: readonly TimelineItem[],
  track: TrackId,
  fromFrame: number,
): Set<string> {
  const later = items
    .filter((it) => it.track === track && it.startFrame >= fromFrame)
    .toSorted((x, y) => x.startFrame - y.startFrame);
  const ids = new Set<string>();
  let chainEnd = fromFrame;
  for (const it of later) {
    if (it.startFrame > chainEnd) break;
    ids.add(it.id);
    chainEnd = Math.max(chainEnd, it.startFrame + it.durationInFrames);
  }
  return ids;
}

type RetimeAction = Extract<Action, { type: 'retime' }>;
export type OverwriteLaneAction = Extract<Action, { type: 'add' | 'retime' | 'remove' | 'split' }>;
type RetimePatch = ReturnType<typeof timingPatch>;

export function retimePatchForItem(s: TimelineState, target: TimelineItem, action: RetimeAction): RetimePatch {
  const rate = frameRateFromFps(s.fps);
  const old = itemTickWindow(target, rate);
  const value = (ticks: string | undefined, frames: number | undefined, fallback: bigint) =>
    ticks !== undefined ? parseTickString(ticks) : frames === undefined ? fallback : framePositionToTick(frames, rate);
  const start = value(action.startTick, action.startFrame === undefined ? undefined : Math.max(0, action.startFrame), old.start);
  let duration = value(action.durationTicks, action.durationInFrames, old.duration);
  let source = value(action.srcInTick, action.srcInFrame, old.source);
  let limit: bigint | undefined;
  if (target.kind === 'audio' && hasOperationalTranscript(target)) {
    limit = keptTickSegments(target.transcript, new Set(target.deletedWordIdx), s.fps, itemEditOpts(target))
      .reduce((sum, run) => sum + run.duration, 0n);
    if (limit === 0n) limit = framePositionToTick(1, rate);
    if (source >= limit) source = limit - 1n;
  } else if (target.kind === 'video' || target.kind === 'audio') {
    const asset = s.assets?.find(a => target.sourceAssetId ? a.id === target.sourceAssetId : a.src === target.src);
    if (asset?.durationInFrames) limit = framePositionToTick(asset.durationInFrames, rate);
  } else if (target.designDurationInFrames) limit = framePositionToTick(target.designDurationInFrames, rate);
  if (limit !== undefined) {
    const speed = legacyNumberRatio(target.playbackRate ?? 1);
    const cap = floorDiv((limit - source) * speed.den, speed.num);
    if (duration > cap) duration = cap;
  }
  return timingPatch(start, duration, source, rate);
}
