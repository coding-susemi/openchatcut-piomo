// Embedded start timecode of a media file, read with the bundled ffprobe.
//
// NLEs conform an interchange file against the timecode a camera wrote into
// the media: DaVinci Resolve reports a clip "not found" when an FCPXML asset
// says it starts at 0 but the file starts at, say, 10:00:00:00. ffprobe exposes
// that start as tags.timecode on the video stream and on the QuickTime/MP4
// tmcd data stream, on the format for MXF, as TIMECODE on a Matroska/WebM
// stream (the alpha proxy), and as time_reference (samples since midnight) for
// Broadcast WAV.
import type { ExportMediaStart } from '../shared/export-media-sources.ts';
import { parseTimecode, TICKS_PER_SECOND, TickError, type Rational } from '../src/editor/ticks.ts';
import { ffprobeBin } from './media-binaries.ts';
import { spawnMediaProcess } from './media-process.ts';

const PROBE_TIMEOUT_MS = 10_000;
const MAX_PROBE_OUTPUT = 64 * 1024;
/** Stills never carry a start timecode; skip the process spawn. */
const STILL_IMAGE = /\.(?:png|jpe?g|webp|gif|svg|avif|heic|heif|bmp|tiff?)$/i;
/** hh:mm:ss:ff; a ';' or '.' before the frames marks drop-frame, as ffmpeg prints it. */
const TIMECODE_LABEL = /^(\d{1,2}):([0-5]\d):([0-5]\d)([:;.])(\d{2,3})$/;

interface Rate {
  readonly num: number;
  readonly den: number;
}

/** A/B seconds per PTS unit, relative to the stream's first presentation timestamp. */
export interface MediaPtsClock {
  readonly origin: bigint;
  readonly timeBase: Rational;
}

/** (PTS - origin) × A/B seconds if ticksPerUnit=1, or × A×T/B in ticks. */
function relativePts(pts: bigint, clock: MediaPtsClock, ticksPerUnit: bigint): Rational {
  const { origin, timeBase: { num, den } } = clock;
  if (pts < 0n || origin < 0n || pts < origin || num <= 0n || den <= 0n) {
    throw new RangeError('Invalid PTS or presentation clock');
  }
  return { num: (pts - origin) * num * ticksPerUnit, den };
}

export function mediaPtsSeconds(pts: bigint, clock: MediaPtsClock): Rational {
  return relativePts(pts, clock, 1n);
}

/** Preserve the rational endpoints by passing their native integer PTS to FFmpeg's trim. */
export function ffmpegTrimArgs(startPts: bigint, endPts: bigint, clock: MediaPtsClock): string[] {
  if (endPts <= startPts) throw new RangeError('Expected a nonempty half-open PTS trim range');
  mediaPtsSeconds(startPts, clock);
  mediaPtsSeconds(endPts, clock);
  // The input filter time base must be A/B. -copyts preserves the origin;
  // trim excludes end_pts and setpts normalizes the retained stream to zero.
  return ['-copyts', '-vf', `trim=start_pts=${startPts}:end_pts=${endPts},setpts=PTS-STARTPTS`];
}

/** Scan display-order VFR [PTS_i,PTS_{i+1}) intervals in the stream's original time base. */
export function coveringVfrFrame(
  tick: bigint, framePts: readonly bigint[], endPts: bigint, clock: MediaPtsClock,
): number | null {
  const end = relativePts(endPts, clock, TICKS_PER_SECOND);
  let later = end.num;
  let covering: number | null = null;
  const position = tick * end.den;
  for (let i = framePts.length - 1; i >= 0; i--) {
    const { num } = relativePts(framePts[i]!, clock, TICKS_PER_SECOND);
    if (num >= later) throw new RangeError('VFR presentation boundaries must strictly increase');
    if (num <= position && position < later) covering = i;
    later = num;
  }
  return covering;
}

type ProbeTags = Readonly<Record<string, unknown>>;

interface ProbeStream {
  readonly codec_type?: unknown;
  readonly r_frame_rate?: unknown;
  readonly avg_frame_rate?: unknown;
  readonly sample_rate?: unknown;
  readonly tags?: ProbeTags;
}

interface ProbeOutput {
  readonly format?: { readonly tags?: ProbeTags };
  readonly streams?: readonly ProbeStream[];
}

function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? a : greatestCommonDivisor(b, a % b);
}

/** "30000/1001" → {30000, 1001}, reduced ("12800/512" → 25/1); null for 0/0 or junk. */
export function parseFrameRate(value: unknown): Rate | null {
  const match = typeof value === 'string' ? /^(\d+)(?:\/(\d+))?$/.exec(value.trim()) : null;
  if (!match) return null;
  const num = Number(match[1]);
  const den = Number(match[2] ?? 1);
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) return null;
  const divisor = greatestCommonDivisor(num, den);
  return { num: num / divisor, den: den / divisor };
}

/**
 * A SMPTE label at its frame rate → exact start. Drop-frame (29.97/59.94) skips
 * frame numbers 0-1 (0-3 at 59.94) of every minute except each tenth, so
 * 01:00:00;00 is frame 107892, i.e. 107892 × 1001/30000 s. Zero starts return
 * null: an asset starting at 0 is what the exporter writes already.
 */
export function timecodeStart(label: string, rate: Rate | null): ExportMediaStart | null {
  const match = TIMECODE_LABEL.exec(label.trim());
  if (!match || !rate) return null;
  const dropFrame = match[4] !== ':';
  if (!Number.isSafeInteger(rate.num) || !Number.isSafeInteger(rate.den)) return null;
  try {
    const frame = String(Number(match[5])).padStart(2, '0');
    const frames = parseTimecode(`${match[1].padStart(2, '0')}:${match[2]}:${match[3]}${dropFrame ? ';' : ':'}${frame}`, {
      num: BigInt(rate.num), den: BigInt(rate.den),
    });
    const value = Number(frames * BigInt(rate.den));
    return value > 0 && Number.isSafeInteger(value)
      ? { value, timescale: rate.num, timecode: label.trim(), dropFrame }
      : null;
  } catch (error) {
    if (error instanceof TickError) return null;
    throw error;
  }
}

/** The `timecode` tag: lowercase from MOV/MP4/MXF, `TIMECODE` from Matroska/WebM. */
function timecodeLabel(tags: ProbeTags | undefined): string | null {
  const label = Object.entries(tags ?? {}).find(([key]) => key.toLowerCase() === 'timecode')?.[1];
  return typeof label === 'string' && label.trim() ? label : null;
}

/** The start ffprobe reported: video stream, then tmcd/data stream, then format timecode, then BWF. */
export function mediaStartFromProbe(probe: ProbeOutput): ExportMediaStart | null {
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const videoRate = parseFrameRate(video?.r_frame_rate) ?? parseFrameRate(video?.avg_frame_rate);
  const labels: Array<{ label: string | null; rate: Rate | null }> = [
    { label: timecodeLabel(video?.tags), rate: videoRate },
    ...streams.filter((stream) => stream.codec_type === 'data').map((stream) => ({
      label: timecodeLabel(stream.tags),
      rate: videoRate ?? parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate),
    })),
    { label: timecodeLabel(probe.format?.tags), rate: videoRate },
  ];
  for (const { label, rate } of labels) {
    const start = label ? timecodeStart(label, rate) : null;
    if (start) return start;
  }
  const reference = probe.format?.tags?.time_reference;
  const sampleRate = Number(streams.find((stream) => stream.codec_type === 'audio')?.sample_rate);
  const samples = typeof reference === 'string' && /^\d+$/.test(reference) ? Number(reference) : 0;
  return Number.isSafeInteger(samples) && samples > 0 && Number.isSafeInteger(sampleRate) && sampleRate > 0
    ? { value: samples, timescale: sampleRate, dropFrame: false }
    : null;
}

function runProbe(path: string): Promise<string> {
  const deferred = Promise.withResolvers<string>();
  const child = spawnMediaProcess(ffprobeBin(), [
    '-v', 'error', '-print_format', 'json',
    '-show_entries',
    'format_tags=timecode,time_reference:stream=codec_type,r_frame_rate,avg_frame_rate,sample_rate:stream_tags=timecode',
    path,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => child.kill('SIGKILL'), PROBE_TIMEOUT_MS);
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_PROBE_OUTPUT) chunks.push(chunk);
  });
  child.stderr.resume();
  child.once('error', (error) => {
    clearTimeout(timer);
    deferred.reject(error);
  });
  child.once('close', (code) => {
    clearTimeout(timer);
    if (code !== 0) deferred.reject(new Error(`ffprobe exited ${code ?? 'on a signal'}`));
    else if (size > MAX_PROBE_OUTPUT) deferred.reject(new Error('ffprobe output too large'));
    else deferred.resolve(Buffer.concat(chunks).toString('utf8'));
  });
  return deferred.promise;
}

/** Embedded start of one media file: null when it carries none; rejects when ffprobe cannot read it. */
export async function probeMediaStart(path: string): Promise<ExportMediaStart | null> {
  if (STILL_IMAGE.test(path)) return null;
  return mediaStartFromProbe(JSON.parse(await runProbe(path)) as ProbeOutput);
}
