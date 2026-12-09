import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, truncate, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTimelineSegments, type SegmentProject } from '../../src/editor/segmentModel.ts';
import { frameRateFromFps, frameToTick, TICKS_PER_SECOND } from '../../src/editor/ticks.ts';
import { timingPatch } from '../../src/editor/reducerTickTiming.ts';
import type { TimelineItem } from '../../src/editor/types.ts';
import { cachedPictureAt, specFor } from '../../src/media/segmentPreview.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { runPreviewProcess } from '../preview-proxy.ts';
import { probeSegment, renderSegment, type SegmentSpec } from './renderer.ts';
import { serveSegment } from './http.ts';
import { outputHashes } from '../../src/editor/segmentHash.ts';
import { SegmentPreviewStore } from './store.ts';

const root = await mkdtemp(join(tmpdir(), 'occ-segment-')), dir = join(root, 'store');
const store = new SegmentPreviewStore(dir), signal = new AbortController().signal;
const fps = 30000 / 1001, rate = frameRateFromFps(fps), F = frameToTick(1n, rate), S = TICKS_PER_SECOND / 48000n;
const ff = (args: string[]) => runPreviewProcess(ffmpegBin(), ['-v', 'error', '-nostdin', '-y', ...args], signal, 30000);
const clip = (id: string, start: bigint, duration: bigint, color = 'white'): TimelineItem => ({
  id, name: id, track: 'V1', kind: 'video', src: `/media/uploads/${color}.mp4`, ...timingPatch(start, duration, 0n, rate),
});
const plan = async (...items: TimelineItem[]) => {
  const project: SegmentProject = { version: 8, activeTimelineId: 'root', assets: [], mediaFolders: [], colorPipeline: 'linear-f32',
    timelines: [{ id: 'root', name: 'fixture', order: 0, width: 64, height: 64, fps, selectedId: null, items }] };
  const model = await buildTimelineSegments(project);
  const specs = [...model.video, ...model.audio].map(s => specFor(s, project, project.timelines[0]));
  return { project, timelineId: 'root', model, specs, ready: new Map<string, string>() };
};
let jobs = 0;
async function generate(s: SegmentSpec, color = 'white', target = store) {
  await target.ensure(s, signal, async (part, abort) => {
    jobs++;
    const video = s.kind === 'video', input = join(root, `source-${jobs}.${video ? 'mp4' : 'wav'}`);
    if (video) await ff(['-f', 'lavfi', '-i', `color=${color}:s=64x64:r=30000/1001`, '-frames:v', String(s.outputFrameCount),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input]);
    else await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-af',
      `afade=t=in:ss=0:ns=1600,atrim=end_sample=${s.outputSampleCount}`, '-c:a', 'pcm_s16le', input]);
    await renderSegment(s, input, part, abort);
  });
  let path = '';
  assert.ok(await target.read(s, signal, async file => { path = file; }));
  return path;
}

try {
  const base = await plan(clip('a', 0n, F)), ripple = await plan(clip('a', 5n * F, F));
  const shifted = await plan(clip('a', S, F)), ntsc = await plan(clip('a', F, F));
  const start = performance.now();
  const [v0, a0] = [await generate(base.specs[0]), await generate(base.specs[1])];
  const cold = performance.now() - start;
  const warmStart = performance.now();
  assert.equal(await generate(ripple.specs[0]), v0); assert.equal(await generate(ripple.specs[1]), a0);
  assert.equal(jobs, 2);
  const warm = performance.now() - warmStart;
  assert.ok(cold > 2 * warm);
  console.log(`linear-f32 cold fixture render+publish ${cold.toFixed(1)}ms; grid-matched ripple ${warm.toFixed(1)}ms (${(cold / warm).toFixed(1)}x); zero new video/audio jobs`);
  const bytes = await readFile(v0), boxes: string[] = [];
  for (let at = 0; at < bytes.length;) {
    assert.ok(at + 8 <= bytes.length);
    const n = bytes.readUInt32BE(at);
    const size = n === 0 ? bytes.length - at : n === 1 ? Number(bytes.readBigUInt64BE(at + 8)) : n;
    assert.ok(Number.isSafeInteger(size) && size >= (n === 1 ? 16 : 8) && at + size <= bytes.length);
    boxes.push(bytes.toString('ascii', at + 4, at + 8)); at += size;
  }
  assert.equal(boxes.filter(b => b === 'moov').length, 1); assert.ok(boxes.includes('mdat'));
  assert.ok(boxes.indexOf('moov') < boxes.indexOf('mdat')); console.log('top-level MP4 boxes:', boxes.join(' -> '));
  const isolated = new SegmentPreviewStore(join(root, 'field-tests'));
  for (const field of ['contentHash', 'startSubFramePhase', 'outputFrameCount', 'startSubSamplePhase', 'outputSampleCount'] as const) {
    const orig = base.specs[field.includes('Sample') ? 1 : 0];
    const oldPath = await generate(orig, 'white', isolated);
    const changed = structuredClone(orig);
    if (field === 'contentHash') changed.contentHash = 'b'.repeat(64);
    else if (changed.kind === 'audio') {
      if (field === 'startSubSamplePhase') changed.startSubSamplePhase = '1';
      else { changed.outputSampleCount++; changed.sampleRange = [0, changed.outputSampleCount]; }
    } else if (field === 'startSubFramePhase') changed.startSubFramePhase = '1';
    else { changed.outputFrameCount++; changed.decodeFrameRange = [0, changed.outputFrameCount]; }
    // Range end is derived from count. All independently hashable inputs except the selected one stay fixed.
    const inputs = (s: SegmentSpec) => s.kind === 'video' ? { contentHash: s.contentHash, startSubFramePhase: s.startSubFramePhase,
      outputFrameCount: s.outputFrameCount, startSubFrameFraction: s.startSubFrameFraction } : { contentHash: s.contentHash,
      startSubSamplePhase: s.startSubSamplePhase, outputSampleCount: s.outputSampleCount };
    const a = inputs(orig), b = inputs(changed);
    assert.deepEqual(Object.keys(a).filter(k => Reflect.get(a, k) !== Reflect.get(b, k)), [field]);
    await assert.rejects(isolated.read(changed, signal, async () => assert.fail()), /stale segment grid/);
    changed.cacheKey = (await outputHashes(changed.contentHash, changed)).cacheKey!;
    assert.notEqual(changed.cacheKey, orig.cacheKey);
    assert.equal(await isolated.read(changed, signal, async () => assert.fail()), false);
    const before = jobs; assert.notEqual(await generate(changed, 'white', isolated), oldPath); assert.equal(jobs, before + 1);
    console.log(`${field} alone: old key rejected; new key miss; one render, new verified path`);
  }
  const unpublished = new SegmentPreviewStore(join(root, 'publish-test')), spec = base.specs[0];
  const http = createServer((req, res) => { void serveSegment(req, res, unpublished).catch(() => res.writeHead(500).end()); });
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
  try {
    const address = http.address(); assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/api/segment-preview?${new URLSearchParams({ spec: JSON.stringify(spec) })}`;
    await unpublished.ensure(spec, signal, async (part, abort) => {
      await copyFile(v0, part); assert.ok(part.endsWith('.part')); assert.ok(await probeSegment(spec, part, abort));
      const get = await fetch(url); assert.equal(get.status, 404); assert.equal((await get.arrayBuffer()).byteLength, 0);
    });
    const get = await fetch(url); assert.equal(get.status, 200); assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
    console.log('HTTP publication: probe-valid .part => GET 404/empty; published => GET 200/identical MP4');
  } finally { await new Promise<void>((done, fail) => http.close(e => e ? fail(e) : done())); }
  assert.equal(base.model.video[0].outputFrameCount, 1); assert.equal(shifted.model.video[0].outputFrameCount, 2);
  assert.equal(await store.read(shifted.specs[0], signal, async () => assert.fail()), false);
  const fresh = new SegmentPreviewStore(join(root, 'fresh'));
  for (const s of [shifted.specs[0], ntsc.specs[1]]) {
    const path = await generate(s);
    assert.deepEqual(await readFile(await generate(s)), await readFile(await generate(s, 'white', fresh)));
    assert.ok(path !== (s.kind === 'video' ? v0 : a0));
  }
  // The one-frame ripple has 1602 samples rather than 1601. Check the PCM payload
  // itself at both edges (an extra zero or a dropped last sample must not pass).
  const wav = await readFile(await generate(ntsc.specs[1]));
  const payload = wav.subarray(wav.indexOf('data') + 8);
  assert.equal(payload.length, 3204); assert.equal(payload.readInt16LE(0), 0);
  assert.ok(Math.abs(payload.readInt16LE(3202) - 4095 * Math.sin(2 * Math.PI * 440 * 1601 / 48000)) < 5);
  console.log('1-sample shift 1->2f and 1601->1602 sample NTSC sine+fade: warm files equal independent builds');

  const right = clip('right', F + S, F - S, 'gray');
  const makeSplit = (color: string) => plan(clip('left', 0n, F + S, color), right);
  for (const [i, color] of ['white', 'black', 'white'].entries()) {
    const split = await makeSplit(color), s = split.specs[0], before = jobs;
    split.ready.set(s.cacheKey, await generate(s, color));
    if (i === 2) assert.equal(jobs, before);
    split.ready.set(split.specs[1].cacheKey, 'stale-right');
    assert.deepEqual(split.model.video.map(x => x.decodeFrameRange), [[0, 2], [1, 2]]);
    const y = color === 'white' ? 235 : 16, values = [];
    for (const frame of [0, 1]) {
      const hit = cachedPictureAt(split, frame);
      if (!frame) {
        assert.ok(hit); const raw = join(root, 'frame.yuv');
        await ff(['-i', hit.src, '-frames:v', '1', '-f', 'rawvideo', raw]);
        values.push((await readFile(raw))[0]);
      } else { assert.equal(hit, null); values.push(y); }
    }
    assert.deepEqual(values, [y, y]);
    assert.equal(cachedPictureAt({ ...split, project: { ...split.project, colorPipeline: 'srgb-legacy' } }, 0), null);
    console.log(`split ${['before', 'edit-left', 'undo'][i]}: frame 0 decoded Y=${values[0]}; frame 1 live, never right; legacy stays live`);
  }
  await assert.rejects(store.ensure({ ...base.specs[0], cacheKey: '../bad' }, signal, async () => assert.fail()));
  await assert.rejects(store.read({ ...shifted.specs[0], cacheKey: base.specs[0].cacheKey }, signal, async () => assert.fail()), /stale/);
  await truncate(v0, 32);
  assert.equal(await store.read(base.specs[0], signal, async () => assert.fail('truncated file served')), false);
  await generate(base.specs[0]);
  const unused = (await plan(clip('new', 0n, F, 'unused'))).specs[0];
  const abort = new AbortController();
  for (const mode of ['abort', 'ENOSPC', 'invalid']) {
    const before = (await readdir(dir)).sort();
    await assert.rejects(store.ensure(unused, mode === 'abort' ? abort.signal : signal, async part => {
      await writeFile(part, 'incomplete');
      if (mode === 'abort') abort.abort();
      if (mode === 'ENOSPC') throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    }));
    assert.deepEqual((await readdir(dir)).sort(), before);
  }
  await store.read(base.specs[0], signal, async pinned => {
    let busy = false;
    await store.prune(0, async path => {
      assert.notEqual(path, pinned);
      if (path === a0) { busy = true; throw Object.assign(Error('busy'), { code: 'EBUSY' }); }
      await unlink(path);
    });
    assert.ok(busy); assert.ok((await readFile(pinned)).length); assert.ok((await readFile(a0)).length);
  });
  assert.equal(store.activePreviewPaths.size, 0);
  console.log('invalid key, stale grid, truncated MP4 rejected; abort/ENOSPC/probe failure: zero orphans; active/EBUSY skipped');
} finally { await rm(root, { recursive: true, force: true }); }
console.log('segment preview store PASS; temporary media removed');
