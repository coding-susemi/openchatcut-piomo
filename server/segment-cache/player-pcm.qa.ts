/** Tap Chromium's decoded output track on the mounted Player's audible element.
 * No cache read, second decode or oracle-controlled sample window. captureStream
 * delivers whole device blocks even beyond EOS; only verified post-EOS silence
 * is discarded, using the duration reported by the element itself. */
export async function readPlayerPcm() {
  const audible = Array.from(document.querySelectorAll<HTMLAudioElement>('.cc-preview-canvas audio'))
    .filter(a => a.currentSrc.startsWith('data:audio/wav') && !a.muted && a.volume > 0);
  if (audible.length !== 1) throw Error(`Expected one active Player PCM sink, got ${audible.length}`);
  const el = audible[0];
  return captureDecodedPcm(el);
}

// Use the same Chromium PCM-to-float transfer function for the independent
// reference WAV. Compare native output floats exactly, without one-LSB slack.
export async function readReferencePcm(src: string) {
  const el = new Audio();
  const ready = new Promise<void>((resolve, reject) => { el.oncanplay = () => resolve(); el.onerror = reject; });
  el.src = src;
  await ready;
  try { return await captureDecodedPcm(el); }
  finally { el.removeAttribute('src'); el.load(); }
}

async function captureDecodedPcm(el: HTMLAudioElement) {
  if (el.playbackRate !== 1 || el.volume !== 1 || !el.paused || Math.abs(el.currentTime) > 1 / 48000) {
    throw Error(`Unexpected Player output clock: rate=${el.playbackRate}, time=${el.currentTime}, paused=${el.paused}`);
  }
  const sampleCount = Math.round(el.duration * 48000);
  const capture = el as HTMLAudioElement & { captureStream(): MediaStream };
  const stream = capture.captureStream(), track = stream.getAudioTracks()[0];
  if (!track) throw Error('Player output has no capturable audio track');
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  const captured: number[] = [];
  let ended = false;
  const stop = () => { ended = true; };
  el.addEventListener('ended', stop);
  try {
    await el.play();
    while (!ended) {
      const result = await Promise.race([reader.read(), new Promise<null>(r => setTimeout(() => r(null), 500))]);
      if (!result || result.done) break;
      const frame = result.value as AudioData;
      try {
        if (frame.sampleRate !== 48000 || frame.numberOfChannels !== 1) throw Error('unexpected Player output format');
        // Do not ask WebCodecs to re-quantize the decoded float samples.
        const values = new Float32Array(frame.numberOfFrames);
        frame.copyTo(values, { planeIndex: 0, format: 'f32-planar' });
        for (const sample of values) captured.push(sample * 32768);
      } finally { frame.close(); }
    }
  } finally {
    el.removeEventListener('ended', stop); el.pause();
    await reader.cancel(); for (const t of stream.getTracks()) t.stop();
  }
  if (!ended || sampleCount <= 0 || !Number.isSafeInteger(sampleCount) || captured.length < sampleCount
    || captured.slice(sampleCount).some(v => v !== 0)) throw Error(`Incomplete Player output or nonzero PCM after EOS (${captured.length}/${sampleCount})`);
  return captured.slice(0, sampleCount);
}
