use crate::json::Json;
use crate::{Cancel, Error, Reply, Result, check};
use std::fs::File;
use std::io::Read;

const MAX_BINS: usize = 120_000;
const SAMPLE_RATE: u32 = 8000;
struct Peaks {
    bin: u32,
    max: u16,
    count: u32,
    carry: Option<u8>,
    bytes: Vec<u8>,
}
impl Peaks {
    fn emit(&mut self) -> Result<()> {
        if self.bytes.len() / 2 >= MAX_BINS {
            return Err(Error::Limit("PCM bins"));
        }
        // Exact round(max(abs(s16)) / 32768 * 1000), including i16::MIN.
        let milli = ((u32::from(self.max) * 1000 + 16384) / 32768) as u16;
        self.bytes.extend(milli.to_le_bytes());
        self.max = 0;
        self.count = 0;
        Ok(())
    }
    fn sample(&mut self, pair: [u8; 2]) -> Result<()> {
        self.max = self.max.max(i16::from_le_bytes(pair).unsigned_abs());
        self.count += 1;
        if self.count == self.bin {
            self.emit()?;
        }
        Ok(())
    }
    fn append(&mut self, mut b: &[u8]) -> Result<()> {
        if b.is_empty() {
            return Ok(());
        }
        if let Some(low) = self.carry.take() {
            self.sample([low, b[0]])?;
            b = &b[1..];
        }
        let mut pairs = b.chunks_exact(2);
        for p in &mut pairs {
            self.sample([p[0], p[1]])?;
        }
        self.carry = pairs.remainder().first().copied();
        Ok(())
    }
}
fn stream(mut r: impl Read, bin: u32, c: &Cancel) -> Result<Reply> {
    let mut peaks = Peaks {
        bin,
        max: 0,
        count: 0,
        carry: None,
        bytes: vec![],
    };
    let mut buf = [0; 32 << 10];
    loop {
        check(c)?;
        let n = r.read(&mut buf)?;
        if n == 0 {
            break;
        }
        peaks.append(&buf[..n])?;
    }
    if peaks.carry.is_some() {
        return Err(Error::Invalid("truncated s16le sample"));
    }
    if peaks.count > 0 {
        peaks.emit()?;
    }
    Ok(Reply::ok(
        format!(
            r#","sampleRate":{SAMPLE_RATE},"samplesPerBin":{bin},"peaksPerSecond":{},"count":{},"format":"u16le-milli""#,
            f64::from(SAMPLE_RATE) / f64::from(bin),
            peaks.bytes.len() / 2
        ),
        peaks.bytes,
    ))
}
pub fn peaks(h: &Json, data: &[u8], c: &Cancel) -> Result<Reply> {
    let bin = h
        .size("samplesPerBin")?
        .try_into()
        .ok()
        .filter(|n| *n > 0)
        .ok_or(Error::Invalid("samplesPerBin must be a positive u32"))?;
    if let Some(path) = h.get("path") {
        if !data.is_empty() {
            return Err(Error::Invalid("choose PCM file or payload"));
        }
        let f = File::open(path.string().ok_or(Error::Invalid("PCM path"))?)?;
        if !f.metadata()?.is_file() {
            return Err(Error::Invalid("expected regular PCM file"));
        }
        stream(f, bin, c)
    } else {
        stream(data, bin, c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_byte_pcm_matches_reference_at_8khz() {
        let values: Vec<i16> = (0u32..8000)
            .map(|i| i.wrapping_mul(1_073_741_789) as i16)
            .collect();
        let data: Vec<u8> = values.iter().flat_map(|v| v.to_le_bytes()).collect();
        let expected: Vec<u16> = values
            .chunks(79)
            .map(|bin| {
                let peak = bin
                    .iter()
                    .map(|s| f64::from(*s).abs() / 32768.)
                    .fold(0., f64::max);
                (peak * 1000.).round() as u16
            })
            .collect();
        for size in [1, 3, 7, 128, 257] {
            let mut p = Peaks {
                bin: 79,
                max: 0,
                count: 0,
                carry: None,
                bytes: vec![],
            };
            for chunk in data.chunks(size) {
                p.append(chunk).unwrap();
            }
            assert!(p.carry.is_none());
            p.emit().unwrap();
            let actual: Vec<_> = p
                .bytes
                .chunks_exact(2)
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect();
            assert_eq!(actual, expected);
        }
    }
}
