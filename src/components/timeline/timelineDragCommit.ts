import type { Action } from '../../editor/reduce';
import { reduce } from '../../editor/reduce';
import { planSlip } from '../../editor/slip';
import { trackKind, type TimelineState, type TrackId } from '../../editor/types';
import { groupMoveIds, moveItemsByDelta } from '../../editor/multiSelect';
import { rateStretchItem } from '../../editor/rateStretch';
import { sourceFramesToTimelineFrames, sourceWindowForTimelineRange } from '../../editor/sourceLimit';
import { editorCommandBus, type EditorCommands } from '../../editor/store';
import { plan, type ProjectSnapshot } from '../../editor/commandPlan';
import { framePositionToTick, frameRateFromFps, toTickString } from '../../editor/ticks';
import { itemTickWindow } from '../../editor/reducerTickTiming';
import type { CommandResult } from '../../editor/commandBus';
import { hasOperationalTranscript } from '../../transcript/types';
import type { Drag, EditMode } from './timelineUtil';
import { isWindowedMotionGraphic } from '../../editor/motionGraphicTime';
import { fineTrim, trimCommand } from './timelineTickDrag';

export interface DragTarget { timelineId: string; snapshot: ProjectSnapshot }
export function captureDragTarget(state: TimelineState, commands: EditorCommands): DragTarget | undefined {
  const bus = editorCommandBus(commands);
  if (!bus) return undefined;
  if (!('id' in state) || typeof state.id !== 'string') throw new Error('Missing drag timelineId');
  return { timelineId: state.id, snapshot: bus.getSnapshot() };
}

/**
 * The right edge of the nearest same-track clip that ends at or before `baseStart`.
 * Used to clamp a left-extend trim so the dragged edge never overlaps its predecessor
 * (which would be rolled back by the overlap guard and "bounce" on release).
 */
export function predecessorRightEdge(state: TimelineState, id: string, track: TrackId | undefined, baseStart: number): number {
  let rightEdge = -Infinity;
  for (const item of state.items) {
    if (item.id === id || item.track !== track) continue;
    const end = item.startFrame + item.durationInFrames;
    if (end > baseStart) continue;
    if (end > rightEdge) rightEdge = end;
  }
  return rightEdge;
}

export function commitCaptionGesture(state: TimelineState, commands: EditorCommands, actions: readonly Action[], target?: DragTarget) {
  if (target && (target.snapshot.revision !== commands.commandRevision() || !('id' in state) || target.timelineId !== state.id)) return;
  const next = actions.reduce(reduce, state);
  if (next !== state) return commands.replaceTimeline(next, target?.snapshot.revision, target?.timelineId);
}

function commitMoveGesture(state: TimelineState, commands: EditorCommands, drag: Drag) {
  const { id, baseStart, deltaF, targetTrack, baseTrack } = drag;
  const validTrack = !!targetTrack
    && trackKind(state, targetTrack) === trackKind(state, baseTrack)
    && !state.tracks?.[targetTrack]?.locked;
  const track = validTrack ? targetTrack : baseTrack;
  if (deltaF === 0 && track === baseTrack) return;
  const ids = groupMoveIds(state, id);
  if (ids.length === 1) {
    commands.moveItem(id, { startFrame: Math.max(0, baseStart + deltaF), track });
    return;
  }
  const next = moveItemsByDelta(
    state,
    ids,
    deltaF,
    track !== baseTrack ? { from: baseTrack, to: track } : null,
  );
  if (next !== state) commands.replaceTimeline(next);
}

function commitTrimGesture(
  state: TimelineState,
  commands: EditorCommands,
  drag: Drag,
  editMode: EditMode,
) {
  const { id, mode, baseStart, baseDur, baseSrcIn, deltaF, baseTrack } = drag;
  if (editMode === 'rate-stretch') {
    const next = rateStretchItem(state, id, mode === 'trim-left' ? 'left' : 'right', deltaF);
    if (next !== state) commands.replaceTimeline(next);
    return;
  }
  if (mode === 'trim-left') {
    const target = state.items.find((item) => item.id === id);
    if (!target) return;
    // A split motion-graphic piece is a window of a longer animation, so its start trims like video.
    const sourceTimed = target.kind === 'video' || target.kind === 'audio' || target.kind === 'sequence'
      || isWindowedMotionGraphic(target);
    const wordDriven = target.kind === 'audio' && hasOperationalTranscript(target);
    // Pictures, MG, text, solids and word-driven audio have no source
    // duration limit: their left edge can extend back to timeline zero.
    // Only real file media (video/plain audio/sequence) are bounded by
    // srcInFrame.
    let earliestDelta = -baseStart;
    if (sourceTimed) {
      const sourceBacktrack = wordDriven
        ? baseSrcIn
        : sourceFramesToTimelineFrames(target, baseSrcIn);
      earliestDelta = Math.max(earliestDelta, -Math.floor(sourceBacktrack));
    }
    // Left-extend must stop at the nearest preceding same-track clip's right edge.
    // Without this clamp the retime would overlap the predecessor and the reducer's
    // overlap guard would roll the whole gesture back — dragging past it would show
    // a preview extension but "bounce" on release.
    earliestDelta = Math.max(earliestDelta, predecessorRightEdge(state, id, baseTrack, baseStart) - baseStart);
    const delta = Math.max(Math.min(deltaF, baseDur - 1), earliestDelta);
    if (delta === 0) return;
    const timing = {
      startFrame: baseStart + delta,
      durationInFrames: baseDur - delta,
      ...(sourceTimed ? {
        srcInFrame: wordDriven
          ? sourceWindowForTimelineRange(
              { srcInFrame: baseSrcIn, playbackRate: 1 },
              delta,
              baseDur - delta,
            ).startFrame
          : sourceWindowForTimelineRange(
              { ...target, srcInFrame: baseSrcIn },
              delta,
              baseDur - delta,
            ).startFrame,
      } : {}),
    };
    commands.setItemTiming(id, timing);
    return;
  }
  const durationInFrames = Math.max(1, baseDur + deltaF);
  const actual = durationInFrames - baseDur;
  if (actual === 0) return;
  if (editMode !== 'trim') {
    commands.setItemTiming(id, { durationInFrames });
    return;
  }
  const clipEnd = baseStart + baseDur;
  const items = state.items.map((item) =>
    item.id === id ? { ...item, durationInFrames }
      : item.track === baseTrack && item.startFrame >= clipEnd
        ? { ...item, startFrame: item.startFrame + actual }
        : item);
  commands.replaceTimeline({ ...state, items });
}

export function commitTimelineDragGesture(
  state: TimelineState,
  commands: EditorCommands,
  drag: Drag,
  editMode: EditMode,
  finePixels?: number,
  sourceHz?: number,
  target = captureDragTarget(state, commands),
): Promise<CommandResult> | void {
  const bus = editorCommandBus(commands);
  if (bus && target) {
    const { timelineId, snapshot } = target;
    const item = state.items.find(i => i.id === drag.id);
    if (!item || bus.getSnapshot().revision !== snapshot.revision) {
      return Promise.resolve({ status: 'stale', revision: bus.getSnapshot().revision, reason: 'Drag preimage changed' });
    }
    const send = async (input: Parameters<typeof plan>[1]): Promise<CommandResult> => {
      try { return await bus.apply(await plan(snapshot, input)); }
      catch (error) { return { status: 'invalid', revision: bus.getSnapshot().revision, reason: String(error) }; }
    };
    if (drag.mode === 'slip') {
      const slip = planSlip(state, item.id, drag.deltaF);
      if (slip.ok && slip.appliedDeltaInFrames !== 0) return send(trimCommand(timelineId, item, state.fps, { srcInFrame: slip.srcInFrame }));
      return;
    }
    if (drag.mode === 'move' && groupMoveIds(state, item.id).length === 1) {
      const rate = frameRateFromFps(state.fps);
      const tick = itemTickWindow(item, rate).start + framePositionToTick(drag.deltaF, rate);
      const toTrackId = drag.targetTrack && trackKind(state, drag.targetTrack) === trackKind(state, item.track)
        && !state.tracks?.[drag.targetTrack]?.locked ? drag.targetTrack : item.track;
      return send({ type: 'move', timelineId, trackId: item.track, itemId: item.id, toTrackId, startTick: toTickString(tick < 0n ? 0n : tick) });
    }
    if (drag.mode.startsWith('trim-') && finePixels !== undefined) {
      const timing = fineTrim(item, state.fps, drag.mode === 'trim-left', finePixels, sourceHz);
      if (timing) return send(trimCommand(timelineId, item, state.fps, timing));
      return;
    }
    if (drag.mode.startsWith('trim-') && editMode !== 'rate-stretch' && (drag.mode === 'trim-left' || editMode !== 'trim')) {
      let receipt: Promise<CommandResult> | undefined;
      commitTrimGesture(state, { ...commands, setItemTiming: (_, timing) => {
        receipt = send(trimCommand(timelineId, item, state.fps, timing));
      } }, drag, editMode);
      return receipt;
    }
    if (bus.sessionStore.getSnapshot().activeTimelineId !== timelineId) return;
  }
  if (finePixels !== undefined && (drag.mode === 'trim-left' || drag.mode === 'trim-right')) {
    const item = state.items.find(it => it.id === drag.id);
    const timing = item && fineTrim(item, state.fps, drag.mode === 'trim-left', finePixels, sourceHz);
    if (timing) commands.setItemTiming(drag.id, timing);
    return;
  }
  if (drag.mode === 'slip') {
    if (Math.abs(drag.deltaF) >= 1e-6) commands.slipItem(drag.id, drag.deltaF);
  } else if (drag.mode === 'move') commitMoveGesture(state, commands, drag);
  else commitTrimGesture(state, commands, drag, editMode);
}
