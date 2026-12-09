import assert from 'node:assert/strict';
import {
  TICKS_PER_SECOND, TickError, addTicks, ceilDiv, compareTicks, floorDiv, formatTimecode,
  frameToTick, nearestFrame, parseTickString, parseTimecode, quantizeTickRange, secondsToTicks,
  speedTicks, splitAtTick, ticksToSecondsString, tickToFrame, toTickString, type FrameRate,
  type TickRange, type TickString,
} from './ticks';

const rate = (num: bigint, den = 1n): FrameRate => ({ num, den });
const ntsc = rate(30_000n, 1001n), ntsc60 = rate(60_000n, 1001n);
const min = -(1n << 63n), max = (1n << 63n) - 1n;
const range = (start: bigint, end: bigint): TickRange => ({ start, end });
const fails = (code: TickError['code'], op: () => unknown) =>
  assert.throws(op, (error) => error instanceof TickError && error.code === code);

assert.equal(TICKS_PER_SECOND, 254_016_000_000n);
const twelve = secondsToTicks(43_200n);
const docEdge: { startTick: TickString } = { startTick: toTickString(twelve) };
assert.equal(docEdge.startTick, '10973491200000000');
const wire = JSON.stringify(docEdge);
assert.equal(wire, '{"startTick":"10973491200000000"}');
assert.deepEqual(JSON.parse(wire), docEdge);
assert.equal(parseTickString(JSON.parse(wire).startTick), twelve);
const oddTick = addTicks(twelve, 1n);
const [left, right] = splitAtTick(range(twelve, twelve + 3n), oddTick);
assert.equal(toTickString(left.end), '10973491200000001');
assert.equal(right.start, left.end);
const oddWire = JSON.stringify({ startTick: toTickString(right.start) });
assert.equal(parseTickString(JSON.parse(oddWire).startTick), oddTick);
assert.throws(() => JSON.stringify({ startTick: oddTick }), TypeError);
console.log(`PASS 12h: 43,200 s -> "${docEdge.startTick}"; JSON ${wire}; adjacent odd tick survives split/save/load`);

assert.equal(ticksToSecondsString(twelve), '43200');
assert.equal(secondsToTicks('-0.125'), -TICKS_PER_SECOND / 8n);
assert.equal(secondsToTicks(-3n, 2n * TICKS_PER_SECOND), -1n);
for (const tick of [min, min + 1n, -1n, 0n, 1n, 42n, twelve, oddTick, max - 1n, max]) {
  assert.equal(secondsToTicks(ticksToSecondsString(tick)), tick);
}
console.log('PASS rational and decimal seconds; decimal display round-trips i64 endpoints');

const rates = [rate(24_000n, 1001n), rate(24n), rate(25n), ntsc, rate(30n),
  rate(48n), rate(50n), ntsc60, rate(60n), rate(120n)];
for (const r of rates) {
  for (const frame of [-1_300_001n, -1n, 0n, 1n, 11_111n, 5_184_001n]) {
    const start = frameToTick(frame, r), end = frameToTick(frame + 1n, r);
    assert.equal(start * r.num, frame * r.den * TICKS_PER_SECOND);
    assert.equal(tickToFrame(start, r), frame);
    assert.equal(tickToFrame(end - 1n, r), frame);
    assert.equal(tickToFrame(start - 1n, r), frame - 1n);
    assert.deepEqual(quantizeTickRange(range(start, end), r), { start: frame, end: frame + 1n });
  }
}
for (const frame of [-1_000_001n, -1n, 1n, 1_000_001n]) {
  const r = rate(11n); // No integral frame period in ticks.
  const t = frameToTick(frame, r);
  assert.equal(tickToFrame(t, r), frame);
  assert.equal(tickToFrame(t - 1n, r), frame - 1n);
}
console.log('PASS 10 frame rates from 24000/1001 to 120/1: exact round-trips and frame ownership; fractional period at 11 fps');

const sampleAtOrAfter = (tick: bigint, hz: bigint) => ceilDiv(tick * hz, TICKS_PER_SECOND);
for (const [hz, sampleTicks] of [[44_100n, 5_760_000n], [48_000n, 5_292_000n]]) {
  assert.equal(TICKS_PER_SECOND, hz * sampleTicks);
  assert.equal(secondsToTicks(1n, hz), sampleTicks);
  for (const sample of [-1n, 0n, 1n, 1_905_120_001n]) {
    const t = sample * sampleTicks;
    assert.equal(sampleAtOrAfter(t - 1n, hz), sample);
    assert.equal(sampleAtOrAfter(t, hz), sample);
    assert.equal(sampleAtOrAfter(t + 1n, hz), sample + 1n);
  }
}
assert.equal(sampleAtOrAfter(frameToTick(1n, ntsc), 48_000n), 1602n);
assert.equal(sampleAtOrAfter(frameToTick(3n, ntsc), 48_000n), 4805n);
assert.equal(sampleAtOrAfter(frameToTick(30_000n, ntsc), 48_000n), 48_048_000n);
console.log('PASS sample boundaries: 44.1 kHz = 5760000 ticks, 48 kHz = 5292000; NTSC frames [1,3) -> samples [1602,4805)');

for (const [n, d, floor, ceil] of [
  [-7n, 3n, -3n, -2n], [7n, -3n, -3n, -2n], [-7n, -3n, 2n, 3n], [7n, 3n, 2n, 3n],
  [-6n, 3n, -2n, -2n], [0n, -3n, 0n, 0n], [min, 1n, min, min], [1n, min, -1n, 0n],
]) {
  assert.equal(floorDiv(n, d), floor);
  assert.equal(ceilDiv(n, d), ceil);
}
const step = frameToTick(1n, ntsc);
assert.deepEqual(quantizeTickRange(range(-step - 1n, -step + 1n), ntsc), { start: -2n, end: 0n });
assert.deepEqual(quantizeTickRange(range(-1n, -1n), ntsc), { start: -1n, end: -1n });
for (const [tick, expected] of [[-step/2n-1n, -1n], [-step/2n, 0n], [step/2n-1n, 0n], [step/2n, 1n]]) {
  assert.equal(nearestFrame(tick, ntsc), expected);
}
const contains = (r: TickRange, t: bigint) => compareTicks(r.start, t) <= 0 && compareTicks(t, r.end) < 0;
const whole = range(-7n, 11n);
for (const at of [-7n, -1n, 0n, 11n]) {
  const [a, b] = splitAtTick(whole, at);
  assert.deepEqual([a, b], [range(-7n, at), range(at, 11n)]);
  for (let t = -8n; t <= 12n; t++) {
    assert.equal(contains(a, t) || contains(b, t), contains(whole, t));
    assert.ok(!(contains(a, t) && contains(b, t)));
  }
}
console.log('PASS signed floor/ceil, nearest ties to later time, half-open covers and splits (including empty)');

// Model a speed slider by holding the source span fixed. Ripple a following clip
// by each incremental duration delta. Independently project source frames and
// rate into absolute 48-kHz samples (no tick conversion or previous rounded edit).
const speeds = [[1n, 1n], [17n, 11n], [4n, 1n], [23n, 13n], [2n, 3n], [41n, 37n], [1n, 1n]];
let fractionalSteps = 0;
let sweeps = 0;
for (let sweep = 0n; sweep < 100n; sweep++) {
  const frames = 91n + sweep % 23n;
  const start = addTicks(oddTick, frameToTick(sweep, ntsc));
  const source = range(start, addTicks(start, frameToTick(frames, ntsc)));
  const gap = (sweep % 3n) * 5_292_000n + 1n;
  const originalFollower = addTicks(source.end, gap);
  let end = source.end, follower = originalFollower;
  for (const [num, den] of speeds) {
    const span = speedTicks(source, num, den);
    assert.equal(span.num * ntsc.num * num, span.den * frames * ntsc.den * TICKS_PER_SECOND * den);
    if (span.den !== 1n) fractionalSteps++;
    const next = addTicks(start, ceilDiv(span.num, span.den));
    follower = addTicks(follower, next - end);
    end = next;
    const clockDen = ntsc.num * num;
    const sourceDurationNum = frames * ntsc.den * TICKS_PER_SECOND * den;
    const expectedSamples = ceilDiv(((start + gap) * clockDen + sourceDurationNum) * 48_000n,
      clockDen * TICKS_PER_SECOND);
    assert.equal(sampleAtOrAfter(follower, 48_000n), expectedSamples);
    assert.equal(follower - end, gap);
  }
  assert.equal(end - source.end, 0n);
  assert.equal(follower - originalFollower, 0n);
  sweeps++;
}
assert.equal(sweeps, 100);
assert.ok(fractionalSteps > 100, 'must exercise non-integral tick speeds, not only reversible whole ticks');
assert.deepEqual(speedTicks(7n, 6n, 4n), { num: 14n, den: 3n });
assert.deepEqual(speedTicks(range(min, max), 4n, 1n), { num: max - min, den: 4n });
console.log(`PASS ${sweeps} NTSC 30000/1001 ripple/speed sweeps: ${fractionalSteps} fractional steps, 0 tick and 0 sample drift at 48 kHz`);

for (const [r, frame, label, df] of [
  [ntsc, 1799n, '00:00:59;29', true], [ntsc, 1800n, '00:01:00;02', true],
  [ntsc, 17_981n, '00:09:59;29', true], [ntsc, 17_982n, '00:10:00;00', true],
  [ntsc, 107_892n, '01:00:00;00', true], [ntsc, 701_298n, '06:30:00;00', true],
  [ntsc60, 3600n, '00:01:00;04', true], [rate(120_000n, 2002n), 215_784n, '01:00:00;00', true],
  [rate(24_000n, 1001n), 86_400n, '01:00:00:00', false],
  [rate(120n), 119n, '00:00:00:119', false], [rate(24n), 8_640_000n, '100:00:00:00', false],
] as const) {
  assert.equal(formatTimecode(frame, r, df), label);
  assert.equal(parseTimecode(label, r), frame);
}
for (const r of [ntsc, ntsc60]) {
  let count = 0n;
  for (; count < 701_298n; count++) {
    assert.equal(parseTimecode(formatTimecode(count, r, true), r), count);
  }
  assert.equal(count, 701_298n);
  assert.equal(parseTimecode(formatTimecode(max, r, true), r), max);
  console.log(`PASS ${count.toLocaleString('en-US')} drop-frame round trips at ${r.num}/${r.den}`);
}

for (const bad of [null, 1n, 42, '', '-1', '-0', '+1', '01', ' 42', '42 ', '42\n', '1.5', '1e3', '0xff', '１２']) {
  fails('malformed', () => parseTickString(bad));
}
assert.equal(parseTickString(toTickString(max)), max);
fails('malformed', () => toTickString(-1n));
fails('overflow', () => parseTickString('9223372036854775808'));
fails('overflow', () => parseTickString('9'.repeat(2000)));
fails('overflow', () => toTickString(max + 1n));
fails('overflow', () => addTicks(max, 1n));
fails('overflow', () => addTicks(min, -1n));
fails('overflow', () => addTicks(max + 1n, -1n)); // invalid inputs cannot cancel
fails('overflow', () => secondsToTicks(min));
fails('overflow', () => frameToTick(max, rate(1n, max)));
fails('overflow', () => tickToFrame(min, rate(max)));
fails('overflow', () => speedTicks(range(max - 1n, max), 1n, 2n));
fails('overflow', () => speedTicks(max, 1n, max));
fails('overflow', () => parseTimecode('2562047788015215:30:08:00', rate(1n)));
fails('malformed', () => secondsToTicks('0.1e2'));
fails('malformed', () => speedTicks(1n, 0n, 1n));
fails('malformed', () => splitAtTick(range(1n, 2n), 3n));
fails('malformed', () => quantizeTickRange(range(1n, 0n), ntsc));
fails('malformed', () => floorDiv(1n, 0n));
fails('malformed', () => ceilDiv(1n, 0n));
fails('unsupported-rate', () => frameToTick(1n, rate(0n)));
fails('unsupported-rate', () => parseTimecode('00:00:00;00', rate(30n)));
fails('unsupported-rate', () => formatTimecode(0n, rate(60n), true));
for (const bad of ['00:01:00;00', '00:01:00;01', '00:00:00:30', '00:60:00:00', '00:00;00:00', '00:00:00:00\n']) {
  fails('malformed', () => parseTimecode(bad, ntsc));
}
fails('malformed', () => parseTimecode('00:01:00;03', ntsc60));
console.log('PASS typed rejection: i64 overflow, malformed TickString, raw bigint JSON, skipped labels and non-drop 30/1 semicolon');
