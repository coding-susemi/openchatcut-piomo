/** Persist only this canonical nonnegative decimal string. Signed edit math stays in bigint. */
export type TickString = string;
export const TICKS_PER_SECOND = 254_016_000_000n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

export type FrameRate = Rational;
export interface TickRange {
  readonly start: bigint;
  readonly end: bigint;
}

type TickErrorCode = 'overflow' | 'malformed' | 'unsupported-rate';
export class TickError extends Error {
  readonly code: TickErrorCode;

  constructor(code: TickErrorCode, message: string) {
    super(message);
    this.name = 'TickError';
    this.code = code;
  }
}

function i64(value: bigint): bigint {
  if (typeof value !== 'bigint') throw new TickError('malformed', 'Expected an integer bigint');
  if (value < I64_MIN || value > I64_MAX) throw new TickError('overflow', 'Value exceeds signed i64');
  return value;
}

export function toTickString(ticks: bigint): TickString {
  if (i64(ticks) < 0n) throw new TickError('malformed', 'Cannot persist a negative tick');
  return ticks.toString();
}

export function parseTickString(value: unknown): bigint {
  if (typeof value !== 'string' || value === '' || /[^0-9]/.test(value)
    || (value.length > 1 && value.startsWith('0'))) {
    throw new TickError('malformed', 'Expected a canonical unsigned decimal TickString');
  }
  // Reject an oversized disk field before constructing an unbounded bigint.
  if (value.length > 19) throw new TickError('overflow', 'TickString exceeds signed i64');
  return i64(BigInt(value));
}

function divisor(n: bigint, d: bigint): void {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || d === 0n) {
    throw new TickError('malformed', 'Expected integer division by a nonzero divisor');
  }
}

/** Signed mathematical division, not truncation toward zero. Intermediates are unbounded. */
export function floorDiv(n: bigint, d: bigint): bigint {
  divisor(n, d);
  const q = n / d;
  return n % d !== 0n && (n < 0n) !== (d < 0n) ? q - 1n : q;
}

export function ceilDiv(n: bigint, d: bigint): bigint {
  divisor(n, d);
  const q = n / d;
  return n % d !== 0n && (n < 0n) === (d < 0n) ? q + 1n : q;
}

// Positive d; halfway belongs to the later tick/frame, also before time zero.
function nearestDiv(n: bigint, d: bigint): bigint {
  return floorDiv(2n * n + d, 2n * d);
}

/** Interpret a legacy Number by its shortest round-trip decimal, including exponent notation. */
export function legacyNumberRatio(value: number): Rational {
  if (!Number.isFinite(value)) throw new TickError('malformed', 'Expected a finite number');
  const [mantissa, exponent = '0'] = value.toString().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const scale = Number(exponent) - fraction.length;
  const num = BigInt(whole + fraction);
  return scale >= 0 ? { num: num * 10n ** BigInt(scale), den: 1n } : { num, den: 10n ** BigInt(-scale) };
}

/** Recover exact broadcast rates at the legacy numeric FPS boundary. */
export function frameRateFromFps(fps: number): FrameRate {
  for (const num of [24_000n, 30_000n, 48_000n, 60_000n, 120_000n]) {
    if (fps === Number(num) / 1001) return { num, den: 1001n };
  }
  const rate = legacyNumberRatio(fps);
  validateRate(rate);
  return rate;
}

/** Legacy fractional frame position -> nearest tick, once, before downstream rounding. */
export function framePositionToTick(frame: number, rate: FrameRate): bigint {
  validateRate(rate);
  const position = legacyNumberRatio(frame);
  return i64(nearestDiv(position.num * TICKS_PER_SECOND * rate.den, position.den * rate.num));
}

/** Whole/ratio bigint seconds, or signed decimal seconds. Round once, at the tick boundary. */
export function secondsToTicks(seconds: bigint | string, denominator = 1n): bigint {
  if (typeof seconds === 'bigint') {
    if (i64(denominator) <= 0n) throw new TickError('malformed', 'Invalid seconds denominator');
    return i64(nearestDiv(i64(seconds) * TICKS_PER_SECOND, denominator));
  }
  const match = typeof seconds === 'string'
    && /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(seconds);
  if (!match || denominator !== 1n) throw new TickError('malformed', 'Expected decimal seconds');
  if (match[2].length > 19) throw new TickError('overflow', 'Seconds exceed tick domain');
  const fraction = match[3] ?? '';
  const num = BigInt(`${match[1]}${match[2]}${fraction}`);
  return i64(nearestDiv(num * TICKS_PER_SECOND, 10n ** BigInt(fraction.length)));
}

/** Decimal seconds for display/transport. One picosecond is < 1 tick, so parsing recovers every tick. */
export function ticksToSecondsString(ticks: bigint): string {
  const scale = 1_000_000_000_000n;
  const ps = nearestDiv(i64(ticks) * scale, TICKS_PER_SECOND);
  const abs = ps < 0n ? -ps : ps;
  const fraction = (abs % scale).toString().padStart(12, '0').replace(/0+$/, '');
  return `${ps < 0n ? '-' : ''}${abs / scale}${fraction ? `.${fraction}` : ''}`;
}

function validateRate(rate: FrameRate): void {
  if (typeof rate?.num !== 'bigint' || typeof rate.den !== 'bigint' || rate.num <= 0n || rate.den <= 0n) {
    throw new TickError('unsupported-rate', 'Expected a positive rational frame rate');
  }
  i64(rate.num);
  i64(rate.den);
}

/** First integer tick on or after the rational frame start. */
export function frameToTick(frame: bigint, rate: FrameRate): bigint {
  validateRate(rate);
  return i64(ceilDiv(i64(frame) * TICKS_PER_SECOND * rate.den, rate.num));
}

/** Physical frame containing the tick; signed times include pre-roll. */
export function tickToFrame(tick: bigint, rate: FrameRate): bigint {
  validateRate(rate);
  return i64(floorDiv(i64(tick) * rate.num, TICKS_PER_SECOND * rate.den));
}

function scaledSamplePosition(tick: bigint, sampleRateHz: number): bigint {
  if (!Number.isSafeInteger(sampleRateHz) || sampleRateHz <= 0) {
    throw new TickError('unsupported-rate', 'Expected a positive integer sample rate');
  }
  return i64(tick) * BigInt(sampleRateHz);
}

/** Index of the sample boundary at or immediately before this tick. */
export function sampleBoundary(tick: bigint, sampleRateHz: number): bigint {
  return floorSampleExclusive(tick, sampleRateHz);
}

export function ceilSample(tick: bigint, sampleRateHz: number): bigint {
  return i64(ceilDiv(scaledSamplePosition(tick, sampleRateHz), TICKS_PER_SECOND));
}

/** Exclusive end index: only samples ending at or before the tick are included. */
export function floorSampleExclusive(tick: bigint, sampleRateHz: number): bigint {
  return i64(floorDiv(scaledSamplePosition(tick, sampleRateHz), TICKS_PER_SECOND));
}

/** Full samples in [start,end): [ceilSample(start), floorSampleExclusive(end)).
 * A sub-sample selection with no full sample collapses to an empty range at start. */
export function containedSampleRange(range: TickRange, sampleRateHz: number): TickRange {
  validateRange(range);
  const start = ceilSample(range.start, sampleRateHz);
  const end = floorSampleExclusive(range.end, sampleRateHz);
  return { start, end: end < start ? start : end };
}

export function nearestFrame(tick: bigint, rate: FrameRate): bigint {
  validateRate(rate);
  return i64(nearestDiv(i64(tick) * rate.num, TICKS_PER_SECOND * rate.den));
}

function validateRange(range: TickRange): void {
  if (!range || i64(range.start) > i64(range.end)) throw new TickError('malformed', 'Invalid tick range');
}

/** Minimal covering [start,end) **in frames**. Empty ranges stay empty. */
export function quantizeTickRange(range: TickRange, rate: FrameRate): { start: bigint; end: bigint } {
  validateRange(range);
  const start = tickToFrame(range.start, rate);
  const end = range.start === range.end ? start : i64(ceilDiv(range.end * rate.num, TICKS_PER_SECOND * rate.den));
  return { start, end };
}

export function splitAtTick(range: TickRange, at: bigint): [TickRange, TickRange] {
  validateRange(range);
  if (i64(at) < range.start || at > range.end) throw new TickError('malformed', 'Split lies outside range');
  return [{ start: range.start, end: at }, { start: at, end: range.end }];
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/** Exact playback duration in ticks: source span / speed. No per-edit rounding. */
export function speedTicks(source: bigint | TickRange, numerator: bigint, denominator: bigint): Rational {
  const range = typeof source === 'bigint' ? { start: 0n, end: source } : source;
  validateRange(range);
  if (i64(numerator) <= 0n || i64(denominator) <= 0n) throw new TickError('malformed', 'Speed must be positive');
  const num = (range.end - range.start) * denominator;
  if (num > I64_MAX * numerator || range.start * numerator + num > I64_MAX * numerator) {
    throw new TickError('overflow', 'Playback duration or end exceeds signed i64');
  }
  const factor = gcd(num, numerator);
  return { num: num / factor, den: numerator / factor };
}

export function addTicks(a: bigint, b: bigint): bigint {
  return i64(i64(a) + i64(b));
}

export function compareTicks(a: bigint, b: bigint): -1 | 0 | 1 {
  return i64(a) < i64(b) ? -1 : a > b ? 1 : 0;
}

function timecodeLayout(rate: FrameRate, dropFrame: boolean): [bigint, bigint] {
  validateRate(rate);
  if (dropFrame) {
    if (rate.num * 1001n === 30_000n * rate.den) return [30n, 2n];
    if (rate.num * 1001n === 60_000n * rate.den) return [60n, 4n];
    throw new TickError('unsupported-rate', 'Drop-frame requires 30000/1001 or 60000/1001');
  }
  const nominal = nearestDiv(rate.num, rate.den);
  if (nominal === 0n) throw new TickError('unsupported-rate', 'No nominal timecode frame rate');
  return [nominal, 0n];
}

const pad2 = (field: bigint): string => field.toString().padStart(2, '0');

/** Format a nonnegative physical frame index without a 24-hour wrap. */
export function formatTimecode(frame: bigint, rate: FrameRate, dropFrame = false): string {
  const [nominal, drop] = timecodeLayout(rate, dropFrame);
  if (i64(frame) < 0n) throw new TickError('malformed', 'Timecode frame must be nonnegative');
  let label = frame;
  if (drop !== 0n) {
    const block = 600n * nominal - 9n * drop;
    const tail = frame % block;
    label += (frame / block) * 9n * drop;
    if (tail >= drop) label += ((tail - drop) / (60n * nominal - drop)) * drop;
  }
  const sec = label / nominal;
  return `${pad2(sec / 3600n)}:${pad2(sec / 60n % 60n)}:${pad2(sec % 60n)}${dropFrame ? ';' : ':'}${pad2(label % nominal)}`;
}

const TIMECODE = /^([0-9]{2}|[1-9][0-9]{2,}):([0-5][0-9]):([0-5][0-9])([:;])([0-9]{2}|[1-9][0-9]{2,})$/;

/** Interchange label -> physical frame index; labels skipped by DF are invalid. */
export function parseTimecode(text: string, rate: FrameRate): bigint {
  const m = typeof text === 'string' && TIMECODE.exec(text);
  if (!m) throw new TickError('malformed', 'Invalid timecode label');
  const [nominal, drop] = timecodeLayout(rate, m[4] === ';');
  if (m[1].length > 19 || m[5].length > 19) throw new TickError('overflow', 'Timecode field exceeds signed i64');
  const mm = BigInt(m[2]), ss = BigInt(m[3]), ff = i64(BigInt(m[5]));
  if (ff >= nominal || (mm % 10n !== 0n && ss === 0n && ff < drop)) {
    throw new TickError('malformed', 'Invalid frame number or skipped drop-frame label');
  }
  const minutes = i64(BigInt(m[1])) * 60n + mm;
  return i64((minutes * 60n + ss) * nominal + ff - (minutes - minutes / 10n) * drop);
}
