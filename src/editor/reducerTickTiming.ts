import type { TimelineItem, TimelineState } from './types.js';
import {
  addTicks, floorDiv, framePositionToTick, frameRateFromFps, legacyNumberRatio, nearestFrame,
  parseTickString, toTickString, TICKS_PER_SECOND, type FrameRate,
} from './ticks.js';

export function itemTickWindow(item: Pick<TimelineItem, 'startFrame' | 'durationInFrames' | 'srcInFrame' | 'startTick' | 'durationTicks' | 'srcInTick'>, rate: FrameRate) {
  const at = (s: string | undefined, n: number) => s === undefined ? framePositionToTick(n, rate) : parseTickString(s);
  const start = at(item.startTick, item.startFrame);
  const duration = at(item.durationTicks, item.durationInFrames);
  const source = at(item.srcInTick, item.srcInFrame ?? 0);
  if (duration <= 0n) throw new RangeError('Empty timeline item');
  return { start, end: addTicks(start, duration), duration, source };
}

export function scaleTicks(delta: bigint, rate: number, inverse = false) {
  const { num, den } = legacyNumberRatio(rate);
  const [n, d] = inverse ? [den, num] : [num, den];
  return floorDiv(2n * delta * n + d, 2n * d);
}

export function timingPatch(start: bigint, duration: bigint, source: bigint, rate: FrameRate) {
  if (duration <= 0n) throw new RangeError('Empty timeline item');
  addTicks(start, duration);
  return {
    startTick: toTickString(start), durationTicks: toTickString(duration), srcInTick: toTickString(source),
    startFrame: Number(nearestFrame(start, rate)), durationInFrames: Math.max(1, Number(nearestFrame(duration, rate))),
    srcInFrame: Number(source * rate.num / (TICKS_PER_SECOND * rate.den))
      + Number(source * rate.num % (TICKS_PER_SECOND * rate.den)) / Number(TICKS_PER_SECOND * rate.den),
  };
}

/** Upgrade only changed objects. Frame-only commands translate their delta relative
 * to the exact preimage, never re-encoding an unrelated sub-frame position. */
export function reconcileEditedTicks(before: TimelineState, after: TimelineState): TimelineState {
  if (before.items === after.items) return after;
  const rate = frameRateFromFps(after.fps);
  const originals = new Map(before.items.map(item => [item.id, item]));
  return { ...after, items: after.items.map(item => {
    const old = originals.get(item.id);
    if (old === item) return item;
    const next = { ...item };
    for (const [tick, frame] of [
      ['startTick', 'startFrame'], ['durationTicks', 'durationInFrames'], ['srcInTick', 'srcInFrame'],
    ] as const) {
      if (old && old[tick] !== undefined && old[tick] === item[tick] && item[frame] !== old[frame]) {
        next[tick] = toTickString(parseTickString(old[tick]) + framePositionToTick((item[frame] ?? 0) - (old[frame] ?? 0), rate));
      } else if (item[tick] === undefined) {
        next[tick] = toTickString(framePositionToTick(item[frame] ?? 0, rate));
      }
    }
    itemTickWindow(next, rate);
    return next;
  }) };
}
