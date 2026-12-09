import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { ffmpegThreadArgs } from '../media-process.ts';
import { runPreviewProcess } from '../preview-proxy.ts';
import { outputHashes, type AudioGrid, type VideoGrid } from '../../src/editor/segmentHash.ts';

/** The browser composites on the original timeline clock. The disk cache
 * stores only a relative stream: neither placement nor proxy URLs go to disk. */
export type SegmentSpec = (VideoGrid | AudioGrid) & {
  cacheKey: string;
  contentHash: string;
  colorPipeline: 'linear-f32' | 'srgb-legacy';
  fps: number;
  width: number;
  height: number;
};
const digest = /^[0-9a-f]{64}$/;
// MP4s minted before the float compositor already used the name 'linear-f32'.
// Validate the producer namespace in the artifact itself, not just its path.
export const pictureNamespace = (s: SegmentSpec) => `occ-picture-v2:${s.colorPipeline}`;
export async function validateSpec(s: SegmentSpec) {
  const video = s.kind === 'video';
  if ((!video && s.kind !== 'audio') || !digest.test(s.cacheKey) || !digest.test(s.contentHash)
    || !['linear-f32', 'srgb-legacy'].includes(s.colorPipeline)
    || !Number.isFinite(s.fps) || s.fps <= 0 || s.fps > 240
    || ![s.width, s.height].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) throw Error('invalid segment');
  const count = video ? s.outputFrameCount : s.outputSampleCount;
  const range = video ? s.decodeFrameRange : s.sampleRange;
  if (!Array.isArray(range) || range.length !== 2 || !range.every(n => Number.isSafeInteger(n) && n >= 0)
    || !Number.isSafeInteger(count) || count <= 0 || count !== range[1] - range[0]
    || !/^-?\d{1,19}$/.test(video ? s.startSubFramePhase : s.startSubSamplePhase)) throw Error('invalid segment grid');
  if ((await outputHashes(s.contentHash, s)).cacheKey !== s.cacheKey) throw Error('stale segment grid');
}

export async function renderSegment(s: SegmentSpec, input: string, part: string, signal: AbortSignal, skipSamples = 0) {
  if (!Number.isSafeInteger(skipSamples) || skipSamples < 0) throw Error('invalid sample offset');
  const video = s.kind === 'video';
  const args = video
    ? ['-map', '0:v:0', '-an', '-c:v', 'copy', '-metadata', `comment=${pictureNamespace(s)}`,
      '-movflags', '+faststart', '-f', 'mp4']
    : ['-map', '0:a:0', '-af', `atrim=start_sample=${skipSamples}:end_sample=${skipSamples + s.outputSampleCount}`,
      '-c:a', 'pcm_s16le', '-ar', '48000', '-f', 'wav'];
  await runPreviewProcess(ffmpegBin(), ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
    '-f', video ? 'mov' : 'wav', '-i', input, '-map_metadata', '-1', ...ffmpegThreadArgs(), ...args, part], signal, 300_000);
}

/** Counting decoded frames (not just the moov header) rejects a truncated mdat. */
export async function probeSegment(s: SegmentSpec, file: string, signal: AbortSignal) {
  const { stdout, stderr } = await runPreviewProcess(ffprobeBin(), ['-v', 'error', '-count_frames',
    '-show_entries', 'stream=codec_name,width,height,avg_frame_rate,nb_read_frames,sample_rate,duration_ts,time_base:format_tags=comment',
    '-of', 'json', file], signal, 120_000);
  const { streams, format } = JSON.parse(stdout);
  const t = streams?.[0];
  if (stderr.trim() || streams?.length !== 1 || !t) return false;
  if (s.kind === 'audio') return t.codec_name === 'pcm_s16le' && t.sample_rate === '48000'
    && t.time_base === '1/48000' && Number(t.duration_ts) === s.outputSampleCount;
  const [num, den] = String(t.avg_frame_rate).split('/').map(Number);
  return format?.tags?.comment === pictureNamespace(s) && t.codec_name === 'h264' && t.width === s.width && t.height === s.height
    && Number(t.nb_read_frames) === s.outputFrameCount && Math.abs(num / den - s.fps) < 0.01;
}
