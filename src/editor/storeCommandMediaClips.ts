import type { AudioAsset } from '../audio/library';
import type { Tpl } from '../types';
import type { AtomicAction } from './reduce';
import { sourceRevisionOf } from './mediaSourceRevision';
import { resolveTimelineRenderPlan, sequenceReferenceError } from './sequenceGraph';
import { sourceFramesToTimelineFrames } from './sourceLimit';
import type { AddAudioResult, AddSequenceResult } from './storeCommands';
import { activeTimeline } from './types';
import type { MediaAsset, ProjectDoc, TimelineItem, TrackId, TrackKind } from './types';

/** Closures buildCommands already owns; media commands only stage actions through them. */
export interface MediaClipCommandsContext {
  getDoc(): ProjectDoc;
  uid(prefix: string): string;
  pickTrack(ref: TrackId | undefined, kind: TrackKind): TrackId;
  placeItem(
    item: Omit<TimelineItem, 'startFrame'>,
    at: { startFrame?: number; ripple?: boolean; overwrite?: boolean } | undefined,
    before?: AtomicAction[],
  ): void;
  dispatchWithTracks(action: AtomicAction, label: string): void;
}

export function addSolidItem(ctx: MediaClipCommandsContext, at?: {
  track?: TrackId;
  startFrame?: number;
  durationInFrames?: number;
  color?: string;
  name?: string;
  ripple?: boolean;
}): string {
  const id = ctx.uid('item');
  ctx.dispatchWithTracks({
    type: 'add',
    startFrame: at?.startFrame,
    ripple: at?.ripple,
    item: {
      id,
      track: ctx.pickTrack(at?.track, 'video'),
      durationInFrames: at?.durationInFrames ?? Math.round(5 * 30),
      kind: 'solid',
      name: at?.name ?? '纯色',
      width: 1920,
      height: 1080,
      props: { color: at?.color ?? '#1a1a1a' },
    },
  }, 'Add solid');
  return id;
}

export function addMotionGraphic(
  ctx: MediaClipCommandsContext,
  tpl: Tpl,
  at?: { track?: TrackId; startFrame?: number; ripple?: boolean; overwrite?: boolean },
): void {
  const item = {
    id: ctx.uid('item'),
    track: ctx.pickTrack(at?.track, 'video'),
    durationInFrames: tpl.durationInFrames,
    kind: 'motion-graphic' as const,
    templateId: tpl.id,
    name: tpl.name,
    code: tpl.code,
    props: { ...tpl.props },
    width: tpl.width,
    height: tpl.height,
  };
  ctx.placeItem(item, at);
}

export function addAudio(
  ctx: MediaClipCommandsContext,
  asset: AudioAsset,
  at?: { track?: TrackId; startFrame?: number; ripple?: boolean; overwrite?: boolean },
): AddAudioResult {
  const assets = ctx.getDoc().assets;
  const exact = assets.find((candidate) => candidate.kind === 'audio' && candidate.id === asset.id && candidate.src === asset.src);
  const sameSource = assets.filter((candidate) => candidate.kind === 'audio' && candidate.src === asset.src);
  const existing = exact ?? (sameSource.length === 1 ? sameSource[0] : undefined);
  const canonical: MediaAsset = existing ?? {
    id: assets.some((candidate) => candidate.id === asset.id) ? ctx.uid('asset') : asset.id,
    kind: 'audio',
    name: asset.name,
    sourceFilename: asset.src.split(/[?#]/, 1)[0]?.split('/').at(-1) || undefined,
    src: asset.src,
    durationInFrames: asset.durationInFrames,
  };
  const item = {
    id: ctx.uid('item'),
    track: ctx.pickTrack(at?.track, 'audio'),
    durationInFrames: asset.durationInFrames,
    kind: 'audio' as const,
    name: asset.name,
    src: asset.src,
    sourceAssetId: canonical.id,
    sourceRevision: sourceRevisionOf(canonical),
    sourceContentHash: canonical.sourceContentHash,
    sourceFilename: canonical.sourceFilename,
    originalFilePath: canonical.originalFilePath,
    volume: 1,
  };
  ctx.placeItem(item, at, existing ? [] : [{ type: 'addAsset', asset: canonical }]);
  return { itemId: item.id, sourceAssetId: canonical.id };
}

export function addTextClip(ctx: MediaClipCommandsContext, at?: {
  track?: TrackId;
  startFrame?: number;
  durationInFrames?: number;
  ripple?: boolean;
  name?: string;
  text?: string;
  fontSize?: number;
  color?: string;
  fontWeight?: number;
  align?: 'left' | 'center' | 'right';
}): string {
  const id = ctx.uid('item');
  const align = at?.align === 'left' || at?.align === 'right' ? at.align : 'center';
  // Text carries no intrinsic raster size, so its layout box must match
  // the canvas it lands on: a hardcoded 16:9 box cover-scales 1.78x (or
  // contain-scales to 56%) on a 9:16 canvas and mis-renders the title.
  const canvas = activeTimeline(ctx.getDoc());
  ctx.dispatchWithTracks({
    type: 'add',
    startFrame: at?.startFrame,
    ripple: at?.ripple,
    item: {
      id,
      track: ctx.pickTrack(at?.track ?? 'V2', 'video'), // titles default to the top video track
      durationInFrames: at?.durationInFrames ?? 90,
      kind: 'text',
      name: at?.name?.trim() || '文字',
      width: canvas?.width ?? 1920,
      height: canvas?.height ?? 1080,
      props: {
        text: at?.text?.trim() || '双击编辑文字',
        fontSize: typeof at?.fontSize === 'number' && Number.isFinite(at.fontSize) ? at.fontSize : 96,
        color: at?.color?.trim() || '#ffffff',
        fontWeight: typeof at?.fontWeight === 'number' && Number.isFinite(at.fontWeight) ? at.fontWeight : 700,
        align,
      },
    },
  }, 'Add title');
  return id;
}

export function addSequence(
  ctx: MediaClipCommandsContext,
  timelineId: string,
  at?: {
    track?: TrackId;
    startFrame?: number;
    sourceStartFrame?: number;
    sourceDurationInFrames?: number;
    playbackRate?: number;
    ripple?: boolean;
  },
): AddSequenceResult {
  const doc = ctx.getDoc();
  const owner = activeTimeline(doc);
  const referenceError = sequenceReferenceError(doc, owner.id, timelineId);
  if (referenceError) {
    return { ok: false, error: referenceError.message, sequenceError: referenceError.toJSON() };
  }
  const target = doc.timelines.find((timeline) => timeline.id === timelineId);
  if (!target) return { ok: false, error: `Cannot add missing timeline ${timelineId}` };
  const sourceDuration = resolveTimelineRenderPlan(doc, timelineId).durationInFrames;
  const sourceStartFrame = Math.max(0, Math.round(at?.sourceStartFrame ?? 0));
  const availableSourceFrames = Math.max(0, sourceDuration - sourceStartFrame);
  if (availableSourceFrames <= 0) {
    return { ok: false, error: `Timeline ${timelineId} has no source frames available from frame ${sourceStartFrame}` };
  }
  const requestedSourceFrames = Math.min(
    availableSourceFrames,
    Math.max(1, at?.sourceDurationInFrames ?? availableSourceFrames),
  );
  const playbackRate = Math.max(0.1, Math.min(8, at?.playbackRate ?? 1));
  const id = ctx.uid('item');
  ctx.dispatchWithTracks({
    type: 'add',
    startFrame: at?.startFrame,
    ripple: at?.ripple,
    item: {
      id,
      track: ctx.pickTrack(at?.track, 'video'),
      durationInFrames: Math.max(1, Math.round(sourceFramesToTimelineFrames({ playbackRate }, requestedSourceFrames))),
      kind: 'sequence',
      timelineId,
      name: target.name,
      width: target.width,
      height: target.height,
      srcInFrame: sourceStartFrame,
      playbackRate,
    },
  }, 'Add sequence');
  return { ok: true, itemId: id };
}
