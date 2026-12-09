import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handlePreviewVideoError, nativePreviewFrame, preparePreviewSource, projectPlaybackItem,
  requestPreviewProxy, resolvePreviewSrc, setClipPreviewAttached } from './previewMedia';
import { shouldAutoRequestPreviewProxy } from './qualityPolicy';
import type { TimelineItem } from '../editor/types';

const source = '/media/uploads/preview-force-check.mp4';
const realFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => {
  calls++;
  return Response.json({
    source: { src: source, durationMs: 1_000, width: 640, height: 360, codec: 'h264', longGop: false },
    proxy: calls === 1
      ? { status: 'not-needed', reason: 'source-compatible' }
      : { status: 'ready', reason: 'forced', previewSrc: '/api/preview-proxy-file?src=check' },
  });
};

await requestPreviewProxy(source);
await requestPreviewProxy(source, true);
await requestPreviewProxy(source, true);
assert.equal(calls, 2, 'forced proxy generation is retried once and cached after it is ready');

const base = 'https://preview.test/';
const item = (name: string): TimelineItem => ({ id: name, name, kind: 'video', track: 'V1',
  src: `/media/uploads/${name}`, startFrame: 0, srcInFrame: 0, durationInFrames: 30 });
const prores = item('camera.mov'), avc = item('avc.mov'), hevc = item('hevc.mov'), dnx = item('dnx.mxf');
const codecs = new Map([[prores.src, 'prores'], [avc.src, 'h264'], [hevc.src, 'hevc'], [dnx.src, 'dnxhd']]);
const requests: string[] = [], probes: string[] = [];
const waiting = { status: 'loading', reason: 'checking-source' } as const;
const proxyUrl = (src: string) => `/api/preview-proxy-file?src=${encodeURIComponent(src)}&playlist=1`;
const ready = (src: string) => ({ status: 'ready', reason: 'vod-viewport', previewSrc: proxyUrl(src) } as const);
globalThis.fetch = async input => {
  const url = new URL(String(input), base), src = url.searchParams.get('src')!;
  if (url.searchParams.has('codecOnly')) {
    probes.push(src);
    return Response.json({ codec: codecs.get(src) });
  }
  requests.push(src);
  return Response.json({ source: { src, codec: codecs.get(src) }, proxy: ready(src) });
};

const master = prores.src!;
assert.equal(projectPlaybackItem(prores).src, undefined, 'unprobed managed master cannot reach video');
assert.equal(resolvePreviewSrc(master, waiting), null);
assert.equal(shouldAutoRequestPreviewProxy('master', 'original', true), true);
await Promise.all([preparePreviewSource(master), preparePreviewSource(master)]);
await preparePreviewSource(master);
assert.deepEqual(probes, [master]);
assert.deepEqual(requests, [master], 'timeline, frame pickers and remounts share one proxy request');
setClipPreviewAttached(prores.id, false);
assert.equal(projectPlaybackItem(prores).src, proxyUrl(master), 'even detached clips cannot bind ProRes');
assert.equal(resolvePreviewSrc(master, ready(master)), proxyUrl(master));
assert.equal(resolvePreviewSrc(master, waiting), null);
assert.equal(prores.src, master, 'project/export master untouched');
await preparePreviewSource(dnx.src!);
assert.equal(projectPlaybackItem(dnx).src, proxyUrl(dnx.src!));
for (const direct of [avc, hevc]) {
  await preparePreviewSource(direct.src!);
  assert.equal(projectPlaybackItem(direct), direct, 'same .mov container, decodable stream stays original');
  assert.ok(!requests.includes(direct.src!), 'codec-only check must not build a proxy');
}

const original = avc.src!;
const fallback = () => handlePreviewVideoError([{ src: original, proxy: ready(original) }], new URL(original, base).href, base);
fallback();
assert.equal(projectPlaybackItem(avc).src, undefined, 'failed master removed while fallback is loading');
await preparePreviewSource(original);
assert.equal(projectPlaybackItem(avc).src, proxyUrl(original));
fallback();
assert.equal(requests.filter(src => src === original).length, 1);
await requestPreviewProxy(hevc.src!, true); // ready proxy exists, but Original is still selected
assert.equal(projectPlaybackItem(hevc), hevc);
handlePreviewVideoError([{ src: hevc.src!, proxy: ready(hevc.src!) }], new URL(hevc.src!, base).href, base);
assert.equal(projectPlaybackItem(hevc).src, proxyUrl(hevc.src!), 'master failure does not invalidate a good proxy');
handlePreviewVideoError([{ src: original, proxy: ready(original) }], new URL(proxyUrl(original), base).href, base);
assert.equal(projectPlaybackItem(avc).src, undefined, 'broken proxy cannot resurrect a rejected master');

const frame = nativePreviewFrame(proxyUrl(master), { ...ready(master), thumbnailSrc: '/api/preview-proxy-file?src=camera.mov&timeMs=0&segment=1' }, 14);
assert.equal(new URL(frame.src!, base).searchParams.get('timeMs'), '12000');
assert.equal(14 - frame.offset, 6, 'frame picker seeks in chunk time');
for (const file of ['../components/SlipTwoUpPreview.tsx', '../tracking/TrackingRegionPicker.tsx']) {
  const code = readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.match(code, /usePreviewMediaSource\(/);
  assert.match(code, /<video\b[^>]*\bsrc=\{preview\.previewSrc\}/s);
}
assert.match(readFileSync(new URL('../components/PreviewPanel.tsx', import.meta.url), 'utf8'),
  /handlePreviewVideoError\(preview\.proxies, failedUrl,/);
console.log('previewMedia.verify: ok');
globalThis.fetch = realFetch;
if (process.argv.includes('--chrome')) await import('../../server/preview-qa/chrome.mts');
