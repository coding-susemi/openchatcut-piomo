import type { TranscriptWord } from '../transcript/types.js';
import type { EditOpts } from '../transcript/edit.js';
import { framePositionToTick, frameRateFromFps, legacyNumberRatio, secondsToTicks } from './ticks.js';

const msTick = (ms: number) => {
  const { num, den } = legacyNumberRatio(ms);
  return secondsToTicks(num, den * 1000n);
};
const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;

/** Audio-domain counterpart of the frame-indexed caption layout. Repack the
 * source runs first; apply the user's trim in the edited stream, not source time. */
export function keptTickSegments(words: TranscriptWord[], deleted: Set<number>, fps: number, opts: EditOpts,
  start = 0n, windowStart = 0n, windowEnd?: bigint) {
  const rate = frameRateFromFps(fps);
  const seq = (opts.playOrder?.length ? opts.playOrder : words.map((_, i) => i))
    .filter(i => i >= 0 && i < words.length && !deleted.has(i));
  const pad = framePositionToTick(Math.floor((opts.cutPadFrames ?? 0) / 2), rate);
  const cap = opts.maxGapFrames === undefined ? undefined : framePositionToTick(opts.maxGapFrames, rate);
  const result: { start: bigint; source: bigint; duration: bigint }[] = [];
  let pos = 0n;
  for (let i = 0; i < seq.length; i++) {
    const first = seq[i]!;
    let last = first, source = msTick(words[first]!.start), end = msTick(words[first]!.end), capped = false;
    if (first > 0 && seq[i - 1] !== first - 1) source -= min(pad, max(0n, source - msTick(words[first - 1]!.end)));
    while (seq[i + 1] === last + 1) {
      const next = last + 1, gap = msTick(words[next]!.start) - end;
      if (gap < 0n) break;
      const ms = opts.gapCapsMs?.[next], bound = ms === undefined ? cap : msTick(ms);
      if (bound !== undefined && gap > bound) { end += bound; capped = true; break; }
      end = msTick(words[next]!.end);
      i++; last++;
    }
    if (!capped && last + 1 < words.length && seq[i + 1] !== last + 1) end += min(pad, max(0n, msTick(words[last + 1]!.start) - end));
    const nextPos = pos + (end > source ? end - source : framePositionToTick(1, rate));
    const lo = max(pos, windowStart), hi = windowEnd === undefined ? nextPos : min(nextPos, windowEnd);
    if (hi > lo) result.push({ start: start + lo - windowStart, source: source + lo - pos, duration: hi - lo });
    pos = nextPos;
  }
  return result;
}
