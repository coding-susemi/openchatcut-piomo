import { randomUUID } from 'node:crypto';
import { realpath, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import {
  h264EncoderAttempts,
  h264EncoderFallbackReason,
  h264EncodingArgs,
  isHardwareH264Encoder,
  probeEncoderQualityMode,
  resolveH264Encoder,
  resolveHwDecodeArgs,
  type H264Encoder,
} from './media-acceleration.ts';
import { ffmpegBin } from './media-binaries.ts';
import {
  createNormalizeAdmission,
  throwIfNormalizationAborted,
} from './media-normalization-admission.ts';
export { normalizationInfo, type NormalizationInfo } from './media-normalization-info.ts';
import type { NormalizeStreamPlan, ProbeMeta } from './media-normalization-probe.ts';
import { run } from './media-normalization-probe.ts';
export {
  normalizeReason,
  probeVideo,
  recommendedBitrate,
  resolveStreamPlan,
  targetDimension,
} from './media-normalization-probe.ts';
export type { NormalizeStreamPlan, ProbeMeta } from './media-normalization-probe.ts';
export {
  displayDimensions,
  isTimebaseLikeFrameRate,
  isVariableFrameRate,
  parseFrameRate,
  playableDurationSeconds,
  resolveTargetFps,
  rotationOf,
  sourceFrameRate,
  summarizeKeyframes,
} from './media-stream-shape.ts';
export type { KeyframeSample, KeyframeSummary, VideoSize } from './media-stream-shape.ts';
export {
  createNormalizeAdmission,
  normalizationAbortError,
  NormalizeAdmissionFullError,
  throwIfNormalizationAborted,
} from './media-normalization-admission.ts';
export type {
  NormalizeAdmission,
  ReleaseNormalizePermit,
} from './media-normalization-admission.ts';

// Normalization implementation is shared by HTTP uploads and native directory imports.
const VIDEO_AUDIO_BITRATE = '160k';
const FFMPEG_TIMEOUT_MS = 60 * 60_000; // long masters
// Interval between forced keyframes when the source GOP is too long to seek.
const FORCED_KEYFRAME_INTERVAL_SECONDS = 1;


export function createNormalizeTempPath(
  outputPath: string,
  createId: () => string = randomUUID,
): string {
  const outputName = basename(outputPath, extname(outputPath));
  return join(dirname(outputPath), `.${outputName}.norm-${createId()}.tmp.mp4`);
}

/** The legacy filename helper remains available; ingest always requests a retained-master target. */
export function resolveNormalizeOutputPath(inputPath: string, preserveInput = false): string {
  const inputName = basename(inputPath);
  const stem = basename(inputName, extname(inputName));
  return join(dirname(inputPath), preserveInput ? `${stem}.normalized.mp4` : `${stem}.mp4`);
}

type ResolveRealpath = (path: string) => Promise<string>;

function normalizeFilesystemIdentity(path: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin' || platform === 'win32') {
    return path.normalize('NFC').toLowerCase();
  }
  return path;
}

export async function resolveNormalizeTargetKey(
  outputPath: string,
  platform: NodeJS.Platform = process.platform,
  resolveRealpath: ResolveRealpath = realpath,
): Promise<string> {
  let targetIdentity: string;
  try {
    targetIdentity = await resolveRealpath(outputPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parentIdentity = await resolveRealpath(dirname(outputPath));
    targetIdentity = join(parentIdentity, basename(outputPath));
  }
  return normalizeFilesystemIdentity(targetIdentity, platform);
}

export const normalizeAdmission = createNormalizeAdmission();

interface TranscodeVideoOptions {
  readonly targetW: number;
  readonly targetH: number;
  readonly targetBitrate: number;
  readonly targetFps: number;
  readonly convertToCfr: boolean;
  /** Source keyframes are too sparse to seek; place one every second. */
  readonly forceKeyframes?: boolean;
}

/** Input-side arguments shared by every normalization attempt. */
function normalizeInputArgs(
  decodeArgs: readonly string[],
  inputPath: string,
  hasAudio: boolean,
  inputOptions: readonly string[] = [],
): string[] {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    ...decodeArgs,
    ...inputOptions,
    '-i', inputPath, '-map', '0:v:0',
    ...(hasAudio ? ['-map', '0:a:0?'] : ['-an']),
  ];
}

export interface TranscodeVideoRuntime {
  readonly preferred: H264Encoder;
  readonly resolveDecodeArgs?: (encoder: H264Encoder) => Promise<string[]>;
  readonly runFfmpeg?: (args: string[]) => Promise<unknown>;
}

export async function encodeTranscodedVideo(
  ffmpeg: string,
  input: { readonly inputPath: string; readonly hasAudio: boolean },
  audioArgs: string[],
  outputArgs: string[],
  options: TranscodeVideoOptions,
  outputPath: string,
  runtime: TranscodeVideoRuntime,
  signal?: AbortSignal,
): Promise<void> {
  const {
    preferred,
    resolveDecodeArgs = (encoder) => resolveHwDecodeArgs(ffmpeg, encoder),
    runFfmpeg = (args) => run(ffmpeg, args, FFMPEG_TIMEOUT_MS, signal),
  } = runtime;
  const filters = [`scale=${options.targetW}:${options.targetH}:flags=lanczos`];
  if (options.convertToCfr) {
    const fps = String(Math.round(options.targetFps * 1000) / 1000);
    filters.push(`fps=fps=${fps}:start_time=0:round=near`);
  }
  const proxyQuality = await probeEncoderQualityMode(ffmpeg, preferred);
  throwIfNormalizationAborted(signal);
  let lastError: unknown;
  for (const encoder of h264EncoderAttempts(preferred)) {
    // Decode setup follows each attempt's encoder: the libx264 retry must not
    // keep a hardware decoder (e.g. `-hwaccel qsv`) that may be what failed.
    const decodeArgs = await resolveDecodeArgs(encoder);
    throwIfNormalizationAborted(signal);
    const args = [
      // A mid-stream size change would otherwise rebuild the filter graph,
      // resetting the fps filter and dropping or duplicating frames around
      // the switch; scale adapts to new input sizes in place.
      ...normalizeInputArgs(decodeArgs, input.inputPath, input.hasAudio, ['-reinit_filter', '0']),
      '-vf', filters.join(','),
      ...h264EncodingArgs({
        encoder,
        targetBitrate: options.targetBitrate,
        maxBitrate: options.targetBitrate,
        bufferSize: options.targetBitrate * 2,
        softwarePreset: 'veryfast',
        ...(proxyQuality ? { hardwareQuality: 23, qualityMode: proxyQuality } : {}),
      }),
      '-profile:v', 'high',
      ...(options.convertToCfr ? ['-fps_mode', 'cfr'] : []),
      ...(options.forceKeyframes
        ? ['-force_key_frames', `expr:gte(t,n_forced*${FORCED_KEYFRAME_INTERVAL_SECONDS})`]
        : []),
      ...audioArgs, ...outputArgs,
    ];
    try {
      await runFfmpeg(args);
      return;
    } catch (error) {
      throwIfNormalizationAborted(signal);
      lastError = error;
      if (!isHardwareH264Encoder(encoder)) throw error;
      console.warn(`[normalize-media] ${encoder} failed (${h264EncoderFallbackReason(encoder, error)}); falling back to libx264`);
      await unlink(outputPath).catch(() => {});
    }
  }
  throw lastError instanceof Error ? lastError : new Error('media normalization failed');
}

export async function encodeNormalized(
  inputPath: string,
  outputPath: string,
  meta: ProbeMeta,
  targetW: number,
  targetH: number,
  targetBitrate: number,
  targetFps: number,
  convertToCfr: boolean,
  streamPlan: NormalizeStreamPlan,
  signal?: AbortSignal,
): Promise<void> {
  const ffmpeg = ffmpegBin();
  const audioArgs = !meta.hasAudio ? [] : streamPlan.transcodeAudio
    ? ['-c:a', 'aac', '-b:a', VIDEO_AUDIO_BITRATE]
    : ['-c:a', 'copy'];
  const outputArgs = ['-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', outputPath];
  if (!streamPlan.transcodeVideo) {
    throwIfNormalizationAborted(signal);
    await run(ffmpeg, [
      ...normalizeInputArgs([], inputPath, meta.hasAudio),
      '-c:v', 'copy', ...audioArgs, ...outputArgs,
    ], FFMPEG_TIMEOUT_MS, signal);
    return;
  }
  // Only video transcoding needs an encoder or hardware decoder probe.
  const preferred = await resolveH264Encoder(ffmpeg);
  throwIfNormalizationAborted(signal);
  await encodeTranscodedVideo(
    ffmpeg,
    { inputPath, hasAudio: meta.hasAudio },
    audioArgs,
    outputArgs,
    { targetW, targetH, targetBitrate, targetFps, convertToCfr, forceKeyframes: meta.longGop === true },
    outputPath,
    { preferred },
    signal,
  );
}

export interface NormalizeEncodeContext {
  inputPath: string;
  outputPath: string;
  tempPath: string;
}
