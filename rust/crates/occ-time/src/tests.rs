use super::*;

const fn rate(num: i64, den: i64) -> FrameRate {
    FrameRate { num, den }
}

const NTSC: FrameRate = rate(30_000, 1001);
const RATES: [FrameRate; 10] = [
    rate(24_000, 1001), rate(24, 1), rate(25, 1), NTSC, rate(30, 1),
    rate(48, 1), rate(50, 1), rate(60_000, 1001), rate(60, 1), rate(120, 1),
];

fn range(start: i64, end: i64) -> TimeRange {
    TimeRange { start: Tick(start), end: Tick(end) }
}

#[test]
fn twelve_hours_and_fractional_seconds() -> Result<()> {
    let twelve = Tick::from_seconds(43_200)?;
    assert_eq!(twelve, Tick(10_973_491_200_000_000));
    assert_eq!(twelve.to_seconds(), Rational { num: 43_200, den: 1 });
    assert_eq!(twelve.to_f64_seconds(), 43_200.0);
    assert_eq!(Tick(-1).to_seconds(), Rational { num: -1, den: 254_016_000_000 });
    assert_eq!(Tick::from_seconds_ratio(1, 44_100)?, Tick(5_760_000));
    assert_eq!(Tick::from_seconds_ratio(1, 48_000)?, Tick(5_292_000));
    assert_eq!(Tick::from_seconds_ratio(-3, 2 * TICKS_PER_SECOND)?, Tick(-1));
    Ok(())
}

#[test]
fn signed_division_all_signs_and_extremes() -> Result<()> {
    for (n, d, floor, ceil) in [
        (-7, 3, -3, -2), (7, -3, -3, -2), (-7, -3, 2, 3), (7, 3, 2, 3),
        (-6, 3, -2, -2), (0, -3, 0, 0), (1, i128::MIN, -1, 0),
        (i128::MIN, i128::MAX, -2, -1), (i128::MIN, 1, i128::MIN, i128::MIN),
    ] {
        assert_eq!((floor_div(n, d)?, ceil_div(n, d)?), (floor, ceil));
    }
    for divide in [floor_div, ceil_div] {
        assert_eq!(divide(i128::MIN, -1), Err(TickError::Overflow));
        assert_eq!(divide(1, 0), Err(TickError::DivisionByZero));
    }
    Ok(())
}

#[test]
fn ten_rates_long_timeline_frame_ownership() -> Result<()> {
    for rate in RATES {
        for f in [-1_300_001, -1, 0, 1, 11_111, 5_184_001] {
            let tick = frame_start(f, rate)?;
            let end = frame_start(f + 1, rate)?;
            assert_eq!(i128::from(tick.0) * i128::from(rate.num),
                i128::from(f) * i128::from(rate.den) * i128::from(TICKS_PER_SECOND));
            assert_eq!(frame_index(tick, rate)?, f);
            assert_eq!(frame_index(Tick(end.0 - 1), rate)?, f);
            assert_eq!(quantize_range(TimeRange { start: tick, end }, rate)?, (f, f + 1));
        }
    }
    // 11 fps does not divide the timebase. Flooring the frame start puts it
    // in the previous frame; rounding the frame duration would accumulate drift.
    for f in [-1_000_001, -1, 1, 1_000_001] {
        let t = frame_start(f, rate(11, 1))?;
        assert_eq!(frame_index(t, rate(11, 1))?, f);
        assert_eq!(frame_index(Tick(t.0 - 1), rate(11, 1))?, f - 1);
    }
    Ok(())
}

#[test]
fn covering_ranges_keep_empty_ranges_and_halfway_ties() -> Result<()> {
    let step = frame_start(1, NTSC)?.0;
    assert_eq!(quantize_range(range(-step - 1, -step + 1), NTSC)?, (-2, 0));
    assert_eq!(quantize_range(range(-1, -1), NTSC)?, (-1, -1));
    assert_eq!(quantize_range(range(1, 0), NTSC), Err(TickError::InvalidRange));
    for (tick, expected) in [(-step/2-1, -1), (-step/2, 0), (step/2-1, 0), (step/2, 1)] {
        assert_eq!(nearest_frame(Tick(tick), NTSC)?, expected);
    }
    let r = range(-7, 11);
    for at in [-7, -2, 11] {
        let (a, b) = split(r, Tick(at))?;
        assert_eq!((a, b), (range(-7, at), range(at, 11)));
        for t in -8..=12 {
            let hits = i32::from((a.start..a.end).contains(&Tick(t)))
                + i32::from((b.start..b.end).contains(&Tick(t)));
            assert_eq!(hits, i32::from((r.start..r.end).contains(&Tick(t))));
        }
    }
    assert_eq!(split(r, Tick(12)), Err(TickError::InvalidRange));
    Ok(())
}

#[test]
fn rational_speed_reduces_without_rounding_or_narrowing_the_product() -> Result<()> {
    assert_eq!(speed(range(-3, 4), 6, 4)?, Rational { num: 14, den: 3 });
    assert_eq!(speed(range(5, 5), 7, 8)?, Rational { num: 0, den: 1 });
    let huge = speed(range(i64::MIN, i64::MAX), 4, 1)?;
    assert_eq!(huge, Rational { num: i128::from(u64::MAX), den: 4 });
    assert_eq!(speed(range(0, 1), -1, 4), Err(TickError::InvalidRatio));
    Ok(())
}

#[test]
fn checked_overflow_not_saturation_or_intermediate_panic() -> Result<()> {
    let overflow = TickError::Overflow;
    for limit in [i64::MIN, i64::MAX] {
        assert_eq!(Tick::from_seconds(limit), Err(overflow));
        assert_eq!(frame_start(limit, rate(1, i64::MAX)), Err(overflow));
        assert_eq!(frame_index(Tick(limit), rate(i64::MAX, 1)), Err(overflow));
        assert_eq!(nearest_frame(Tick(limit), rate(i64::MAX, 1)), Err(overflow));
        // Large period factors are valid when the final result still fits.
        let identity = rate(i64::MAX, i64::MAX);
        assert_eq!(frame_start(1, identity)?, Tick(TICKS_PER_SECOND));
    }
    assert_eq!(Tick(i64::MAX).checked_add(Tick(1)), Err(overflow));
    assert_eq!(Tick(i64::MIN).checked_add(Tick(-1)), Err(overflow));
    assert_eq!(speed(range(i64::MAX - 1, i64::MAX), 1, 2), Err(overflow));
    assert_eq!(speed(range(0, i64::MAX), 1, i64::MAX), Err(overflow));
    assert_eq!(frame_start(1, rate(0, 1)), Err(TickError::UnsupportedRate));
    Ok(())
}

#[test]
fn timecode_independent_minute_tenth_hour_vectors() -> Result<()> {
    for (rate, frame, label, drop) in [
        (NTSC, 1799, "00:00:59;29", true), (NTSC, 1800, "00:01:00;02", true),
        (NTSC, 17_981, "00:09:59;29", true), (NTSC, 17_982, "00:10:00;00", true),
        (NTSC, 107_892, "01:00:00;00", true), (NTSC, 701_298, "06:30:00;00", true),
        (rate(60_000, 1001), 3600, "00:01:00;04", true),
        (rate(120_000, 2002), 215_784, "01:00:00;00", true),
        (rate(24_000, 1001), 86_400, "01:00:00:00", false),
        (rate(120, 1), 119, "00:00:00:119", false),
        (rate(24, 1), 8_640_000, "100:00:00:00", false),
    ] {
        assert_eq!(format_timecode(frame, rate, drop)?, label);
        assert_eq!(parse_timecode(label, rate)?, frame);
    }
    Ok(())
}

#[test]
fn drop_frame_701298_physical_label_round_trips_at_each_ntsc_rate() -> Result<()> {
    for rate in [NTSC, rate(60_000, 1001)] {
        for frame in 0..701_298 {
            let label = format_timecode(frame, rate, true)?;
            assert_eq!(parse_timecode(&label, rate)?, frame);
        }
    }
    Ok(())
}

#[test]
fn timecode_rejects_wrong_rate_skipped_labels_bad_fields_and_overflow() {
    assert_eq!(parse_timecode("00:00:00;00", rate(30, 1)), Err(TickError::UnsupportedRate));
    assert_eq!(format_timecode(0, rate(60, 1), true), Err(TickError::UnsupportedRate));
    for (label, rate) in [
        ("00:01:00;00", NTSC), ("01:01:00;01", NTSC), ("00:01:00;03", rate(60_000, 1001)),
        ("00:60:00:00", NTSC), ("00:00:00:30", NTSC), (" 00:00:00:00", NTSC),
        ("00:00;00:00", NTSC), ("00:00:00:00\n", NTSC), ("０0:00:00:00", NTSC),
    ] {
        assert_eq!(parse_timecode(label, rate), Err(TickError::MalformedTimecode), "{label}");
    }
    assert_eq!(parse_timecode("9223372036854775807:59:59:00", rate(i64::MAX, 1)),
        Err(TickError::Overflow));
    // Max frame is valid; only one *past* it must fail.
    let last = format_timecode(i64::MAX, NTSC, true).unwrap();
    assert_eq!(parse_timecode(&last, NTSC), Ok(i64::MAX));
    assert_eq!(parse_timecode("2562047788015215:30:08:00", rate(1, 1)), Err(TickError::Overflow));
}
