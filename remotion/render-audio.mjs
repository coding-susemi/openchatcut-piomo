import { renderMedia } from '@remotion/renderer';
import { compensateAacEncoderDelay, remotionFfRunner, rendersRemotionAacTrack } from './aac-encoder-delay.mjs';
import { binariesDirectory } from './render-environment.mjs';

/** renderMedia, then restore the AAC encoder delay its ADTS audio track dropped (see aac-encoder-delay.mjs). */
export async function renderMediaWithAlignedAudio(options, abortSignal) {
  const result = await renderMedia(options);
  if (rendersRemotionAacTrack(options)) {
    await compensateAacEncoderDelay({
      file: options.outputLocation,
      run: remotionFfRunner({ binariesDirectory: options.binariesDirectory ?? binariesDirectory(), signal: abortSignal }),
    });
  }
  return result;
}
