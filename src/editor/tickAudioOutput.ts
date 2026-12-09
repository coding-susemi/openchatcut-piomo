import type { TimelineItem } from './clipTypes.js';
import { itemTickWindow } from './reducerTickTiming.js';
import {
  frameRateFromFps, frameToTick, legacyNumberRatio, quantizeTickRange, sampleBoundary, toTickString, TICKS_PER_SECOND,
} from './ticks.js';

const HZ = 48_000;
export function tickAudioOutput(item: Pick<TimelineItem, 'startTick' | 'durationTicks' | 'srcInTick' | 'sourceSampleRateHz' | 'playbackRate' | 'startFrame' | 'durationInFrames' | 'srcInFrame'>, fps: number, sourceHz = item.sourceSampleRateHz ?? HZ) {
  const rate = frameRateFromFps(fps);
  const w = itemTickWindow(item, rate);
  const frames = quantizeTickRange(w, rate);
  const start = Number(sampleBoundary(w.start, HZ)), end = Number(sampleBoundary(w.end, HZ));
  const enclosingStart = Number(sampleBoundary(frameToTick(frames.start, rate), HZ));
  return {
    from: Number(frames.start), frames: Number(frames.end - frames.start), start, end, enclosingStart,
    source: Number(sampleBoundary(w.source, sourceHz)), sourceTick: toTickString(w.source),
    native: w.start * BigInt(HZ) % TICKS_PER_SECOND === 0n && w.end * BigInt(HZ) % TICKS_PER_SECOND === 0n
      && w.source * BigInt(sourceHz) % TICKS_PER_SECOND === 0n && w.start === frameToTick(frames.start, rate) && w.end === frameToTick(frames.end, rate)
      && w.source === frameToTick(BigInt(Math.round(item.srcInFrame ?? 0)), rate),
    sourceHz, speed: item.playbackRate ?? 1,
  };
}
export type TickAudioOutput = ReturnType<typeof tickAudioOutput>;

export function chunkSample(frame: number, fps: number) {
  return Number(sampleBoundary(frameToTick(BigInt(frame), frameRateFromFps(fps)), HZ));
}

/** Output frames are only mount envelopes. Clip at the exact shared sample boundary
 * and index the source relative to the unrounded clip origin, including after seeks. */
export function renderTickPcm(plan: TickAudioOutput, from: number, to: number,
  readSample: (sourceIndex: number) => number): Float32Array {
  const pcm = new Float32Array(to - from);
  const { num, den } = legacyNumberRatio(plan.speed);
  const step = num * BigInt(plan.sourceHz), divisor = den * BigInt(HZ);
  const lo = Math.max(from, plan.start), hi = Math.min(to, plan.end);
  let phase = BigInt(lo - plan.start) * step;
  for (let i = lo; i < hi; i++, phase += step) {
    const index = plan.source + Number(phase / divisor);
    const fraction = Number(phase % divisor) / Number(divisor);
    const a = readSample(index);
    pcm[i - from] = fraction ? a + fraction * (readSample(index + 1) - a) : a;
  }
  return pcm;
}

/** Bounded same-origin/data WAV source also readable by the headless audio muxer. */
export function wavSource(channels: Float32Array[]) {
  const length = channels[0]!.length, count = channels.length;
  const bytes = new Uint8Array(44 + length * count * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, text: string) => bytes.set(new TextEncoder().encode(text), at);
  tag(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, count, true);
  view.setUint32(24, HZ, true); view.setUint32(28, HZ * count * 2, true);
  view.setUint16(32, count * 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, bytes.length - 44, true);
  for (let i = 0; i < length; i++) for (let c = 0; c < count; c++) {
    const v = Math.min(1, Math.max(-1, channels[c]![i]!));
    view.setInt16(44 + (i * count + c) * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:audio/wav;base64,${btoa(binary)}`;
}

export async function tickPcmSource(src: string, plan: TickAudioOutput, from: number, to: number, signal: AbortSignal) {
  const { ALL_FORMATS, AudioSampleSink, Input, UrlSource } = await import('mediabunny');
  signal.throwIfAborted();
  const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(src) });
  const close = () => input.dispose();
  signal.addEventListener('abort', close, { once: true });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    const hz = await track.getSampleRate();
    const source = Number(sampleBoundary(BigInt(plan.sourceTick), hz));
    const origin = await input.getFirstTimestamp();
    const lo = source + Math.floor(Math.max(0, from - plan.start) * plan.speed * hz / HZ);
    const hi = source + Math.ceil(Math.max(0, Math.min(to, plan.end) - plan.start) * plan.speed * hz / HZ) + 2;
    const channels = Array.from({ length: await track.getNumberOfChannels() }, () => new Float32Array(Math.max(0, hi - lo)));
    const sink = new AudioSampleSink(track);
    for await (const buffer of sink.samples(origin + lo / hz, origin + hi / hz)) {
      try {
        const offset = Math.round((buffer.timestamp - origin) * hz) - lo;
        const a = Math.max(0, -offset), b = Math.min(buffer.numberOfFrames, hi - lo - offset);
        if (b <= a) continue;
        for (let c = 0; c < Math.min(buffer.numberOfChannels, channels.length); c++) {
          buffer.copyTo(channels[c]!.subarray(offset + a, offset + b), {
            planeIndex: c, format: 'f32-planar', frameOffset: a, frameCount: b - a,
          });
        }
      } finally { buffer.close(); }
    }
    return wavSource(channels.map(data => renderTickPcm({ ...plan, source, sourceHz: hz }, from, to, i => data[i - lo] ?? 0)));
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
