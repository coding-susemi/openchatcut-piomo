import type { TimelineItem } from '../../editor/types';
import { frameRateFromFps, secondsToTicks } from '../../editor/ticks';
import { itemTickWindow, scaleTicks, timingPatch } from '../../editor/reducerTickTiming';

/** Alt + trim handle: one source-rate sample per horizontal CSS pixel. */
export function fineTrim(item: TimelineItem, fps: number, left: boolean, pixels: number, sourceHz = item.sourceSampleRateHz ?? 48000) {
  const rate = frameRateFromFps(fps);
  const w = itemTickWindow(item, rate);
  const delta = secondsToTicks(BigInt(Math.round(pixels)), BigInt(sourceHz));
  const duration = w.duration + (left ? -delta : delta);
  const start = w.start + (left ? delta : 0n);
  const source = w.source + (left ? scaleTicks(delta, item.playbackRate ?? 1) : 0n);
  if (!delta || duration <= 0n || start < 0n || source < 0n) return null;
  return timingPatch(start, duration, source, rate);
}

/** Old assets lack probe metadata. Inspect the original track on an explicit
 * fine gesture only; never start media work for selection or ordinary dragging. */
export async function fineDragRate(item: TimelineItem, signal: AbortSignal) {
  if (item.sourceSampleRateHz) return item.sourceSampleRateHz;
  if (!item.src || (item.kind !== 'audio' && item.kind !== 'video')) return 48000;
  const { ALL_FORMATS, Input, UrlSource } = await import('mediabunny');
  signal.throwIfAborted();
  const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(item.src) });
  const dispose = () => input.dispose();
  signal.addEventListener('abort', dispose, { once: true });
  try {
    return (await (await input.getPrimaryAudioTrack())?.getSampleRate()) ?? 48000;
  } finally { signal.removeEventListener('abort', dispose); dispose(); }
}
