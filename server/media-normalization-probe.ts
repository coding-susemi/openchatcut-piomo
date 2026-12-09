import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { ffprobeBin } from './media-binaries.ts';
import {
  normalizationAbortError,
  throwIfNormalizationAborted,
} from './media-normalization-admission.ts';
import { ffmpegThreadArgs, spawnMediaProcess } from './media-process.ts';
import { GOP_SAMPLE_SECONDS } from './preview-proxy.ts';
import {
  displayDimensions,
  isMatroskaFamily,
  isTimebaseLikeFrameRate,
  isVariableFrameRate,
  parseFrameRate,
  rotationOf,
  summarizeKeyframes,
  type KeyframeSample,
  type VideoSize,
} from './media-stream-shape.ts';

// Normalization planning: probing plus the compatibility and bitrate decisions.
const MAX_DIMENSION = 1920;
const SKIP_MAX_SOURCE_BITRATE_BPS = 8_000_000;
const TARGET_PEAK_BITRATE_BPS = 8_000_000;
const TARGET_FLOOR_BITRATE_BPS = 1_500_000;
const REFERENCE_PIXELS = 1920 * 1080;
// Soft cap for optional optimization only; compatibility fixes such as VFR to
// CFR conversion still run for large sources.
const LARGE_SOURCE_BYTES = 1.5 * 1024 * 1024 * 1024;

export function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  throwIfNormalizationAborted(signal);
  const deferred = Promise.withResolvers<{ stdout: string; stderr: string }>();
  const child = spawnMediaProcess(cmd, [...ffmpegThreadArgs(), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let settled = false;
  let terminalError: Error | undefined;
  const finish = (error?: Error): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (error) deferred.reject(error);
    else deferred.resolve({ stdout, stderr });
  };
  const onAbort = (): void => {
    terminalError = normalizationAbortError(signal);
    child.kill('SIGKILL');
  };
  const timer = setTimeout(() => {
    terminalError = new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`);
    child.kill('SIGKILL');
  }, timeoutMs);
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout = `${stdout}${String(chunk)}`.slice(-1_000_000);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${String(chunk)}`.slice(-8_000);
  });
  child.once('error', (error) => finish(error));
  child.once('close', (code) => finish(terminalError ?? (code === 0
    ? undefined
    : new Error(`${cmd} exit ${code}: ${stderr.slice(-600)}`))));
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  return deferred.promise;
}

export interface ProbeMeta {
  width: number;
  height: number;
  duration: number;
  videoCodec: string;
  audioCodec: string;
  hasAudio: boolean;
  sourceBitrate: number;
  size: number;
  avgFrameRate?: number;
  nominalFrameRate?: number;
  frameCount?: number;
  variableFrameRate: boolean;
  /** Distinct displayed sizes in stream order, when keyframes show more than one. */
  resolutionChanges?: readonly VideoSize[];
  /** Keyframe gaps exceed the seekable limit (see parseLongGop). */
  longGop?: boolean;
}

// Whole-file keyframe scans decode one frame per GOP; long masters need more
// than the plain probe budget.
const KEYFRAME_SCAN_TIMEOUT_MS = 10 * 60_000;

async function probeKeyframes(
  path: string,
  wholeFile: boolean,
  signal?: AbortSignal,
): Promise<KeyframeSample[] | undefined> {
  try {
    const { stdout } = await run(
      ffprobeBin(),
      [
        '-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
        ...(wholeFile ? [] : ['-read_intervals', `%+${GOP_SAMPLE_SECONDS}`]),
        '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time,width,height',
        '-of', 'json', path,
      ],
      wholeFile ? KEYFRAME_SCAN_TIMEOUT_MS : 30_000,
      signal,
    );
    const parsed = JSON.parse(stdout || '{}') as { frames?: KeyframeSample[] };
    return Array.isArray(parsed.frames) ? parsed.frames : [];
  } catch (error) {
    throwIfNormalizationAborted(signal);
    // The keyframe scan only refines the plan; a failure keeps the
    // stream-header view rather than rejecting an otherwise readable file.
    console.warn(`[normalize-media] keyframe scan failed for ${basename(path)}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function probeVideo(path: string, signal?: AbortSignal): Promise<ProbeMeta> {
  const { stdout } = await run(
    ffprobeBin(),
    [
      '-v', 'error',
      '-show_streams', '-show_format', '-of', 'json',
      path,
    ],
    30_000,
    signal,
  );
  const data = JSON.parse(stdout || '{}') as {
    streams?: Array<Record<string, unknown>>;
    format?: { duration?: string; bit_rate?: string; size?: string; format_name?: string };
  };
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (!video) throw new Error('no video stream');
  const codedWidth = Number(video.width) || 0;
  const codedHeight = Number(video.height) || 0;
  if (codedWidth <= 0 || codedHeight <= 0) throw new Error('video stream has invalid dimensions');
  // Portrait footage is usually stored landscape-coded with a rotation
  // side-data/tag; swap so the asset aspect reflects the displayed frame.
  const rotation = rotationOf(video);
  const dimensions = displayDimensions(codedWidth, codedHeight, rotation);
  const duration = Number(data.format?.duration) || 0;
  const size = Number(data.format?.size) || (await stat(path)).size;
  throwIfNormalizationAborted(signal);
  let sourceBitrate = Number(video.bit_rate) || Number(data.format?.bit_rate) || 0;
  if (!sourceBitrate && duration > 0) sourceBitrate = Math.floor((size * 8) / duration);
  const avgFrameRate = parseFrameRate(video.avg_frame_rate);
  const nominalFrameRate = parseFrameRate(video.r_frame_rate);
  const parsedFrameCount = Number(video.nb_frames);
  const frameCount = Number.isInteger(parsedFrameCount) && parsedFrameCount > 0 ? parsedFrameCount : undefined;
  // Stream headers only describe the first frame. Browser recordings start
  // small and switch resolution as bandwidth allows, so WebM/Matroska and
  // timebase-only sources get a whole-file keyframe scan; everything else
  // samples the leading window for GOP length, like the preview probe.
  const wholeFile = isMatroskaFamily(String(data.format?.format_name ?? ''))
    || isTimebaseLikeFrameRate(avgFrameRate, nominalFrameRate);
  const keyframes = await probeKeyframes(path, wholeFile, signal);
  const summary = keyframes ? summarizeKeyframes(keyframes, rotation, duration, wholeFile) : undefined;
  const largest = summary?.largest
    && summary.largest.width * summary.largest.height > dimensions.width * dimensions.height
    ? summary.largest
    : dimensions;
  return {
    width: largest.width,
    height: largest.height,
    duration,
    videoCodec: String(video.codec_name || ''),
    audioCodec: String(audio?.codec_name || ''),
    hasAudio: Boolean(audio?.codec_name),
    sourceBitrate,
    size,
    avgFrameRate,
    nominalFrameRate,
    frameCount,
    variableFrameRate: isVariableFrameRate(avgFrameRate, nominalFrameRate),
    ...(summary && summary.sizes.length > 1 ? { resolutionChanges: summary.sizes } : {}),
    ...(summary ? { longGop: summary.longGop } : {}),
  };
}

function compatibleVideoCodec(codec: string): boolean {
  return ['h264', 'avc', 'avc1', 'hevc', 'h265', 'hev1', 'hvc1', 'vp8', 'vp9', 'av1'].includes(codec.toLowerCase());
}

function compatibleAudioCodec(codec: string): boolean {
  if (!codec) return true;
  return ['aac', 'flac', 'mp3', 'mp4a', 'opus', 'vorbis'].includes(codec.toLowerCase());
}

export interface NormalizeStreamPlan {
  transcodeVideo: boolean;
  transcodeAudio: boolean;
}

export function resolveStreamPlan(
  meta: Pick<ProbeMeta, 'videoCodec' | 'audioCodec' | 'hasAudio'> & Pick<Partial<ProbeMeta>, 'resolutionChanges'>,
  optimizeOutput: boolean,
  convertToCfr: boolean,
): NormalizeStreamPlan {
  return {
    // A stream copy would keep the mid-stream size switches.
    transcodeVideo: optimizeOutput || convertToCfr || Boolean(meta.resolutionChanges)
      || !compatibleVideoCodec(meta.videoCodec),
    transcodeAudio: meta.hasAudio && (optimizeOutput || !compatibleAudioCodec(meta.audioCodec)),
  };
}

export function targetDimension(width: number, height: number, optimize: boolean): { w: number; h: number } {
  const longest = Math.max(width, height);
  let w = width;
  let h = height;
  if (optimize && longest > MAX_DIMENSION) {
    const scale = MAX_DIMENSION / longest;
    w = Math.round(width * scale);
    h = Math.round(height * scale);
  }
  if (w % 2) w += 1;
  if (h % 2) h += 1;
  return { w: Math.max(2, w), h: Math.max(2, h) };
}

export function recommendedBitrate(width: number, height: number): number {
  const scaled = TARGET_PEAK_BITRATE_BPS * ((width * height) / REFERENCE_PIXELS);
  const clamped = Math.min(TARGET_PEAK_BITRATE_BPS, Math.max(TARGET_FLOOR_BITRATE_BPS, scaled));
  return Math.ceil(clamped / 1000) * 1000;
}

export function normalizeReason(
  meta: ProbeMeta,
  targetBitrate: number,
  forceCfr: boolean,
  optimize: boolean,
): string | null {
  const compatibility: string[] = [];
  if (forceCfr || meta.variableFrameRate) {
    const avg = meta.avgFrameRate?.toFixed(3) ?? 'unknown';
    const nominal = meta.nominalFrameRate?.toFixed(3) ?? 'unknown';
    compatibility.push(`variable frame rate detected (avg ${avg}, nominal ${nominal})`);
  }
  if (meta.resolutionChanges) {
    const sizes = meta.resolutionChanges.map((size) => `${size.width}x${size.height}`).join(' -> ');
    compatibility.push(`resolution changes mid-stream (${sizes})`);
  }
  if (forceCfr) return 'constant frame rate conversion requested';
  if (!compatibleVideoCodec(meta.videoCodec)) {
    compatibility.push(`video codec ${meta.videoCodec || 'unknown'} is not browser-aligned`);
  }
  if (meta.hasAudio && !compatibleAudioCodec(meta.audioCodec)) {
    compatibility.push(`audio codec ${meta.audioCodec || 'unknown'} is not browser-aligned`);
  }
  if (compatibility.length) return compatibility.join('; ');
  if (!optimize) return null;
  if (meta.width > MAX_DIMENSION || meta.height > MAX_DIMENSION) {
    return `dimensions ${meta.width}x${meta.height} exceed ${MAX_DIMENSION}px`;
  }
  if (meta.sourceBitrate > 0) {
    const efficient = Math.max(targetBitrate * 1.15, SKIP_MAX_SOURCE_BITRATE_BPS);
    if (meta.sourceBitrate > efficient) return 'source bitrate exceeds efficient threshold';
  }
  // Very large files even if "compatible" (e.g. long 1080p high quality) — soft cap ~1.5GB
  if (meta.size > LARGE_SOURCE_BYTES) return 'source file larger than 1.5GB';
  return null;
}
