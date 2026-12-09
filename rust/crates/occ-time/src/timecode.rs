use crate::{FrameRate, Result, TickError, narrow, nearest_div};

// Counts physical frames (00..59 at 59.94). Equivalent rational rates agree.
fn layout(rate: FrameRate, drop_frame: bool) -> Result<(i128, i128)> {
    let (num, den) = rate.parts()?;
    if drop_frame {
        return if num * 1001 == 30_000 * den {
            Ok((30, 2))
        } else if num * 1001 == 60_000 * den {
            Ok((60, 4))
        } else {
            Err(TickError::UnsupportedRate)
        };
    }
    let nominal = nearest_div(num, den)?;
    if nominal == 0 {
        return Err(TickError::UnsupportedRate);
    }
    Ok((nominal, 0))
}

/// Display a nonnegative physical frame. Hours do not wrap after 24 hours.
pub fn format_timecode(frame: i64, rate: FrameRate, drop_frame: bool) -> Result<String> {
    let (nominal, drop) = layout(rate, drop_frame)?;
    if frame < 0 {
        return Err(TickError::MalformedTimecode);
    }
    let frame = i128::from(frame);
    let mut label = frame;
    if drop != 0 {
        let short_minute = 60 * nominal - drop;
        let block = 600 * nominal - 9 * drop;
        let tail = frame % block;
        label += frame / block * 9 * drop;
        // The first minute of each block is full; the other nine skip labels.
        if tail >= drop {
            label += (tail - drop) / short_minute * drop;
        }
    }
    let ff = label % nominal;
    let seconds = label / nominal;
    let (hh, mm, ss) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    let sep = if drop_frame { ';' } else { ':' };
    Ok(format!("{hh:02}:{mm:02}:{ss:02}{sep}{ff:02}"))
}

fn digits(s: &str, extended: bool) -> Result<i128> {
    if s.len() < 2
        || (s.len() > 2 && (!extended || s.starts_with('0')))
        || !s.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(TickError::MalformedTimecode);
    }
    s.parse::<i64>().map(i128::from).map_err(|_| TickError::Overflow)
}

/// Parse a label to its physical frame index, rejecting nonexistent drop labels.
pub fn parse_timecode(text: &str, rate: FrameRate) -> Result<i64> {
    let drop_frame = text.contains(';');
    let (clock, ff) = text
        .rsplit_once(if drop_frame { ';' } else { ':' })
        .ok_or(TickError::MalformedTimecode)?;
    let mut fields = clock.split(':');
    let mut next = || fields.next().ok_or(TickError::MalformedTimecode);
    let hh = digits(next()?, true)?;
    let mm = digits(next()?, false)?;
    let ss = digits(next()?, false)?;
    let ff = digits(ff, true)?;
    let (nominal, drop) = layout(rate, drop_frame)?;
    if fields.next().is_some() || mm >= 60 || ss >= 60 || ff >= nominal
        || (mm % 10 != 0 && ss == 0 && ff < drop)
    {
        return Err(TickError::MalformedTimecode);
    }
    let minutes = hh * 60 + mm;
    let label = (minutes * 60 + ss)
        .checked_mul(nominal)
        .and_then(|n| n.checked_add(ff))
        .ok_or(TickError::Overflow)?;
    narrow(label - (minutes - minutes / 10) * drop)
}
