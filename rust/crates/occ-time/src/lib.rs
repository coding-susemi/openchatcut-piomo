//! Exact media time. Frames are physical indices; timecode is just a label.
#![forbid(unsafe_code)]

use std::fmt;

mod timecode;
pub use timecode::{format_timecode, parse_timecode};

#[cfg(test)]
mod tests;

pub const TICKS_PER_SECOND: i64 = 254_016_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub struct Tick(pub i64);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameRate {
    pub num: i64,
    pub den: i64,
}

/// Half-open interval. Equal endpoints denote the empty range.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TimeRange {
    pub start: Tick,
    pub end: Tick,
}

/// A reduced result; its numerator may need more than 64 bits even if its value fits.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Rational {
    pub num: i128,
    pub den: i128,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TickError {
    Overflow,
    DivisionByZero,
    InvalidRange,
    InvalidRatio,
    UnsupportedRate,
    MalformedTimecode,
}

impl fmt::Display for TickError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Overflow => "time value exceeds the integer domain",
            Self::DivisionByZero => "cannot divide by zero",
            Self::InvalidRange => "reversed range or split outside range",
            Self::InvalidRatio => "invalid rational time or playback speed",
            Self::UnsupportedRate => "unsupported frame rate for this operation",
            Self::MalformedTimecode => "invalid timecode or skipped frame label",
        })
    }
}

impl std::error::Error for TickError {}

type Result<T> = std::result::Result<T, TickError>;

fn narrow(n: i128) -> Result<i64> {
    i64::try_from(n).map_err(|_| TickError::Overflow)
}

fn reduced(num: i128, den: i128) -> Rational {
    // All callers have a positive denominator. No negation of a signed minimum.
    let (mut a, mut b) = (num, den);
    while b != 0 {
        (a, b) = (b, a.rem_euclid(b));
    }
    Rational {
        num: num / a,
        den: den / a,
    }
}

fn quotient_remainder(n: i128, d: i128) -> Result<(i128, i128)> {
    if d == 0 {
        return Err(TickError::DivisionByZero);
    }
    let q = n.checked_div(d).ok_or(TickError::Overflow)?;
    Ok((q, n % d))
}

pub fn floor_div(n: i128, d: i128) -> Result<i128> {
    let (q, r) = quotient_remainder(n, d)?;
    Ok(q - i128::from(r != 0 && (r < 0) != (d < 0)))
}

pub fn ceil_div(n: i128, d: i128) -> Result<i128> {
    let (q, r) = quotient_remainder(n, d)?;
    Ok(q + i128::from(r != 0 && (r < 0) == (d < 0)))
}

// Positive d. On a halfway tie choose the later time (including before zero).
fn nearest_div(n: i128, d: i128) -> Result<i128> {
    let r = n.rem_euclid(d);
    Ok(floor_div(n, d)? + i128::from(r >= d - r))
}

impl Tick {
    pub fn from_seconds(seconds: i64) -> Result<Self> {
        Self::from_seconds_ratio(seconds, 1)
    }

    /// Quantize a rational number of seconds once, to the nearest tick.
    pub fn from_seconds_ratio(num: i64, den: i64) -> Result<Self> {
        if den <= 0 {
            return Err(TickError::InvalidRatio);
        }
        let n = i128::from(num) * i128::from(TICKS_PER_SECOND);
        Ok(Self(narrow(nearest_div(n, i128::from(den))?)?))
    }

    /// Exact reduced seconds, including sub-second and negative times.
    pub fn to_seconds(self) -> Rational {
        reduced(i128::from(self.0), i128::from(TICKS_PER_SECOND))
    }

    /// Lossy display adapter only. Never feed this back into edit arithmetic.
    pub fn to_f64_seconds(self) -> f64 {
        self.0 as f64 / TICKS_PER_SECOND as f64
    }

    pub fn checked_add(self, other: Self) -> Result<Self> {
        Ok(Self(narrow(i128::from(self.0) + i128::from(other.0))?))
    }
}

impl FrameRate {
    fn parts(self) -> Result<(i128, i128)> {
        if self.num <= 0 || self.den <= 0 {
            return Err(TickError::UnsupportedRate);
        }
        Ok((i128::from(self.num), i128::from(self.den)))
    }

    // Scaled frame position = tick * num / period. Never round a frame duration.
    fn scale(self) -> Result<(i128, i128)> {
        let (num, den) = self.parts()?;
        Ok((num, den * i128::from(TICKS_PER_SECOND)))
    }
}

pub fn frame_index(tick: Tick, rate: FrameRate) -> Result<i64> {
    let (num, period) = rate.scale()?;
    narrow(floor_div(i128::from(tick.0) * num, period)?)
}

/// First integer tick on or after the frame's rational start.
pub fn frame_start(frame: i64, rate: FrameRate) -> Result<Tick> {
    let (num, period) = rate.scale()?;
    let product = i128::from(frame)
        .checked_mul(period)
        .ok_or(TickError::Overflow)?;
    Ok(Tick(narrow(ceil_div(product, num)?)?))
}

pub fn nearest_frame(tick: Tick, rate: FrameRate) -> Result<i64> {
    let (num, period) = rate.scale()?;
    narrow(nearest_div(i128::from(tick.0) * num, period)?)
}

impl TimeRange {
    fn validate(self) -> Result<()> {
        if self.start > self.end {
            return Err(TickError::InvalidRange);
        }
        Ok(())
    }
}

/// Smallest covering half-open range **in frames**. An empty cut stays empty.
pub fn quantize_range(range: TimeRange, rate: FrameRate) -> Result<(i64, i64)> {
    range.validate()?;
    let first = frame_index(range.start, rate)?;
    if range.start == range.end {
        return Ok((first, first));
    }
    let (num, period) = rate.scale()?;
    let end = ceil_div(i128::from(range.end.0) * num, period)?;
    Ok((first, narrow(end)?))
}

pub fn split(range: TimeRange, at: Tick) -> Result<(TimeRange, TimeRange)> {
    if !(range.start..=range.end).contains(&at) {
        return Err(TickError::InvalidRange);
    }
    Ok((TimeRange { end: at, ..range }, TimeRange { start: at, ..range }))
}

/// Exact playback duration in ticks: source span / (numerator / denominator).
/// Keep the fraction until choosing an output boundary; do not round on each edit.
pub fn speed(range: TimeRange, numerator: i64, denominator: i64) -> Result<Rational> {
    range.validate()?;
    if numerator <= 0 || denominator <= 0 {
        return Err(TickError::InvalidRatio);
    }
    let span = i128::from(range.end.0) - i128::from(range.start.0);
    // span <= 2^64 - 1, denominator <= 2^63 - 1: their product fits i128.
    let num = span * i128::from(denominator);
    let den = i128::from(numerator);
    let max_end_delta = i128::from(i64::MAX) - i128::from(range.start.0);
    if num > max_end_delta.min(i128::from(i64::MAX)) * den {
        return Err(TickError::Overflow);
    }
    Ok(reduced(num, den))
}
