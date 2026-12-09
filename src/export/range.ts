import { floorDiv, TICKS_PER_SECOND, type FrameRate } from '../editor/ticks.js';

/**
 * Convert the public half-open range [startFrame, endFrameExclusive) to
 * Remotion's inclusive frameRange. A full-range export omits frameRange.
 */
export function normalizeFrameRange(
  durationInFrames: number,
  startFrame?: number,
  endFrameExclusive?: number,
): [number, number] | undefined {
  if (!Number.isSafeInteger(durationInFrames) || durationInFrames < 1) {
    throw new RangeError('durationInFrames must be a positive integer');
  }
  const start = startFrame ?? 0;
  const end = endFrameExclusive ?? durationInFrames;
  validateFrameBounds(start, end, durationInFrames);
  return start === 0 && end === durationInFrames ? undefined : [start, end - 1];
}

function validateFrameBounds(start: number, end: number, limit: number): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    throw new RangeError('frame range boundaries must be safe integers');
  }
  if (start < 0 || end <= start || end > limit) {
    throw new RangeError(`frame range must satisfy 0 <= startFrame < endFrameExclusive <= ${limit}`);
  }
}

/** FPS stays fractional; only the half-open range's offsets and length are integers. */
export function remotionFrameProps(rate: FrameRate, startFrame: number, endFrameExclusive: number) {
  if (rate.num <= 0n || rate.den <= 0n) throw new RangeError('Expected a positive frame rate');
  const fps = Number(rate.num) / Number(rate.den);
  if (!Number.isFinite(fps) || fps <= 0) throw new RangeError('Expected a finite positive FPS');
  validateFrameBounds(startFrame, endFrameExclusive, Number.MAX_SAFE_INTEGER);
  return { fps, from: startFrame, durationInFrames: endFrameExclusive - startFrame };
}

/** WebCodecs accepts microseconds; this adapter quantizes absolute ticks on the 1 ms grid. */
export function webCodecsTimestampUs(tick: bigint): number {
  const timestamp = Number(floorDiv(tick * 1000n, TICKS_PER_SECOND) * 1000n);
  if (!Number.isSafeInteger(timestamp)) throw new RangeError('WebCodecs timestamp overflow');
  return timestamp;
}
