import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Player } from '@remotion/player';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ffmpegBin } from '../../server/media-binaries.ts';
import {
  coveringVfrFrame, ffmpegTrimArgs, mediaPtsSeconds, timecodeStart,
} from '../../server/media-timecode.ts';
import { exportDuration, planExport } from '../../server/plugins/export-plan.ts';
import { fmtRuler, rulerGridClock, rulerGridSteps } from '../components/timeline/timelineUtil';
import { normalizeFrameRange, remotionFrameProps, webCodecsTimestampUs } from '../export/range';
import { resolveTimelineRenderPlan } from './sequenceGraph';
import { remainingSourceFrames } from './sourceLimit';
import {
  addTicks, ceilSample, containedSampleRange, floorSampleExclusive, framePositionToTick, frameRateFromFps,
  frameToTick, sampleBoundary, secondsToTicks, tickToFrame,
} from './ticks';
import { timelineDuration, type Timeline } from './timelineTypes';

const ntsc = { num: 30_000n, den: 1001n };
const fps = 30_000 / 1001;
const tickAt = (frame: bigint) => frameToTick(frame, ntsc);
const clock = { origin: 0n, timeBase: { num: ntsc.den, den: ntsc.num } };
const trim = ffmpegTrimArgs(1n, 3n, clock);
assert.deepEqual(trim, ['-copyts', '-vf', 'trim=start_pts=1:end_pts=3,setpts=PTS-STARTPTS']);
assert.deepEqual(mediaPtsSeconds(3n, clock), { num: 3003n, den: 30_000n });
assert.deepEqual(mediaPtsSeconds(103n, { ...clock, origin: 100n }), { num: 3003n, den: 30_000n });
const hashFrames = (filters: string[]) => execFileSync(ffmpegBin(), [
  '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=64x48:r=30000/1001:d=0.2',
  ...filters, '-fps_mode', 'passthrough', '-f', 'framemd5', '-',
], { encoding: 'utf8' }).split(/\r?\n/).filter((line) => /^\d+,/.test(line))
  .map((line) => line.split(',').map((part) => part.trim()));
const allFrames = hashFrames([]);
assert.equal(allFrames.length, 6);
assert.equal(new Set(allFrames.map((row) => row[5])).size, allFrames.length, 'fixture frames must be distinguishable');
const trimmed = hashFrames(trim);
assert.deepEqual(trimmed.map((row) => row[5]), allFrames.slice(1, 3).map((row) => row[5]));
assert.deepEqual(trimmed.map((row) => row[2]), ['0', '1']);
console.log(`ffmpegBin() [1,3) at 30000/1001: ${trim.join(' ')}; source frame hashes [1,2], output PTS [0,1]`);

const vfr = { origin: 100n, timeBase: { num: 1n, den: 1000n } };
const covering = (tick: bigint) => coveringVfrFrame(tick, [100n, 141n, 174n], 223n, vfr);
assert.equal(covering(secondsToTicks('0.041') - 1n), 0, 'not the nearest presentation timestamp');
assert.equal(covering(secondsToTicks('0.041')), 1, 'exact boundary belongs to the later frame');
assert.equal(covering(secondsToTicks('0.123')), null, 'exclusive end');
assert.equal(webCodecsTimestampUs(tickAt(1n)), 33_000);
assert.equal(webCodecsTimestampUs(tickAt(3n)), 100_000);

const samples = containedSampleRange({ start: tickAt(1n), end: tickAt(3n) }, 48_000);
assert.deepEqual(samples, { start: 1602n, end: 4804n });
// Point membership uses ceil at both ends: sample 4804 starts before the
// frame-3 cut (4804.8), but its full duration is not contained in the cut.
const sampleStarts = { start: ceilSample(tickAt(1n), 48_000), end: ceilSample(tickAt(3n), 48_000) };
assert.deepEqual(sampleStarts, { start: 1602n, end: 4805n });
const step = 5_292_000n;
assert.equal(sampleBoundary(step, 48_000), 1n);
assert.equal(sampleBoundary(5_760_000n, 44_100), 1n);
assert.equal(ceilSample(-1n, 48_000), 0n);
assert.equal(floorSampleExclusive(-1n, 48_000), -1n);
assert(samples.start * step >= tickAt(1n) && (samples.start - 1n) * step < tickAt(1n));
assert(samples.end * step <= tickAt(3n) && (samples.end + 1n) * step > tickAt(3n));
assert.deepEqual(containedSampleRange({ start: step + 1n, end: step + 2n }, 48_000), { start: 2n, end: 2n });
const totalSamples = sampleBoundary(tickAt(30_000n), 48_000);
assert.equal(totalSamples, 48_048_000n);
console.log(`[1,3) NTSC at 48 kHz: sample starts [${sampleStarts.start},${sampleStarts.end}); fully contained samples [${samples.start},${samples.end}); half-open invariant holds`);
console.log('sampleBoundary(5_760_000n,44100) === 1n; sampleBoundary(5_292_000n,48000) === 1n');
console.log(`30,000 frames at 30000/1001 === ${totalSamples.toLocaleString('en-US')} samples at 48 kHz`);

const props = remotionFrameProps(ntsc, 1, 2);
assert.deepEqual(props, { fps, from: 1, durationInFrames: 1 });
assert(Number.isInteger(props.durationInFrames) && Number.isInteger(props.from));
const playerMarkup = renderToStaticMarkup(createElement(Player, {
  fps: props.fps, durationInFrames: props.durationInFrames, compositionWidth: 64, compositionHeight: 48,
  component: () => null, acknowledgeRemotionLicense: true,
}));
assert.match(playerMarkup, /<div/);
assert.deepEqual(normalizeFrameRange(30, 1, 3), [1, 2]);
console.log(`Remotion adapter props: fps=30000/1001 (${props.fps}), durationInFrames=${props.durationInFrames}, from=${props.from}; Player SSR smoke passed`);

const empty: Timeline = {
  id: 'root', name: 'Root', order: 0, fps: 30.125, width: 64, height: 48,
  selectedId: null, tracks: {}, trackOrder: [], items: [],
};
assert.equal(timelineDuration(empty), 31);
assert.equal(exportDuration(empty), 31);
assert.equal(planExport({ state: empty }).totalFrames, 31);
assert.equal(resolveTimelineRenderPlan({ timelines: [empty], assets: [] }, empty.id).durationInFrames, 31);
assert.equal(remainingSourceFrames(
  { kind: 'video', src: '/v', playbackRate: 0.35 }, 0.3,
  [{ id: 'v', kind: 'video', src: '/v', name: 'v', durationInFrames: 1 }],
), 2, 'floor only after exact fractional source window and speed math');
assert.deepEqual(frameRateFromFps(fps), ntsc);
const pxPerFrame = 2;
const gridSteps = rulerGridSteps(pxPerFrame, fps);
assert.equal(gridSteps.majorFrames, fps, 'the live controller selects a one-second step without frame rounding');
const grid = rulerGridClock(fps, gridSteps.majorFrames, gridSteps.minorFrames);
assert.equal(grid.major(1).tick, secondsToTicks(1n));
assert.equal(grid.minorOffset(1), fps / 4, 'minor subdivisions keep their fractional frames');
for (let ordinal = 0; ordinal <= 1001; ordinal++) {
  assert.equal(grid.major(ordinal).tick, secondsToTicks(BigInt(ordinal)), `ruler tick drift at ordinal ${ordinal}`);
}
const mark = grid.major(1001);
assert.equal(mark.tick, tickAt(30_000n));
assert.equal(mark.frame, 30_000);
assert.notEqual(mark.frame, 30_030);
assert.equal(mark.frame * pxPerFrame, 60_000);
assert.equal(mark.label, '16:41');
assert.equal(fmtRuler(30_000, fps), '16:41');
console.log(`live ruler 30000/1001 at ${pxPerFrame} px/frame: ordinal 1001 = ${mark.tick} ticks = frame ${mark.frame} (not 30030), ${mark.frame * pxPerFrame} px, label ${mark.label}; 0 cumulative tick drift`);

assert.throws(() => ffmpegTrimArgs(-1n, 3n, clock), /PTS/);
assert.throws(() => ffmpegTrimArgs(1n, 1n, clock), /nonempty/);
assert.throws(() => normalizeFrameRange(1.5), /durationInFrames/);
assert.throws(() => remotionFrameProps(ntsc, 0, 1.5), /integer/);
assert.throws(() => remotionFrameProps(ntsc, 1, 1), /startFrame/);
assert.equal(timecodeStart('00:01:00;01', { num: 30_000, den: 1001 }), null, 'skipped drop-frame label');
console.log('rejected negative PTS, fractional duration, empty [f,f), and skipped drop-frame label');

let chained = 0n;
for (let i = 1; i <= 100; i++) {
  chained = addTicks(chained, tickAt(300n));
  const frame = tickToFrame(chained, ntsc);
  assert.equal(frame, BigInt(300 * i));
  chained = framePositionToTick(Number(frame), ntsc);
}
assert.equal(chained - tickAt(30_000n), 0n);
assert.equal(sampleBoundary(chained, 48_000) - totalSamples, 0n);
console.log('100 chained NTSC frame/tick conversions: 0 tick and 0 sample drift');
