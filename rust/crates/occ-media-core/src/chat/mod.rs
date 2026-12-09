#[cfg(test)]
mod fast_test;
mod parse;
#[cfg(test)]
mod profile_test;
mod runs;
mod view;
mod windows;

use crate::json::Json;
use crate::{Cancel, Error, Reply, Result, check};
use runs::{Record, Scratch, Sorter};
use std::fs::File;
use std::io::{BufRead, BufReader};

const MAX_BYTES: u64 = 512 << 20;
const MAX_RECORD: usize = 256 << 10;
const MAX_EVENTS: u64 = 2_000_000;

struct Budget {
    remaining: u64,
    ordinal: u64,
    bytes: u64,
    end: i64,
}
impl Budget {
    fn add(&mut self, r: Record, end: i64, sort: &mut Sorter, tmp: &mut Scratch) -> Result<()> {
        if self.ordinal == MAX_EVENTS {
            return Err(Error::Limit("event count"));
        }
        self.ordinal += 1;
        self.end = self.end.max(end);
        sort.push(r, tmp)
    }
}
// fill_buf rather than lines()/read_until(): a missing newline must not allocate
// the entire file. The byte budget also applies if the open file grows.
fn scan(
    path: &str,
    budget: &mut Budget,
    c: &Cancel,
    mut visit: impl FnMut(&str, &mut Budget) -> Result<()>,
) -> Result<()> {
    let file = File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(Error::Invalid("expected regular signal file"));
    }
    if meta.len() > budget.remaining {
        return Err(Error::Limit("signal input bytes"));
    }
    let mut reader = BufReader::with_capacity(64 << 10, file);
    let mut line = Vec::new();
    let mut first = true;
    loop {
        check(c)?;
        let b = reader.fill_buf()?;
        let eof = b.is_empty();
        let count = b
            .iter()
            .position(|b| *b == b'\n')
            .map_or(b.len(), |i| i + 1);
        budget.remaining = budget
            .remaining
            .checked_sub(count as u64)
            .ok_or(Error::Limit("signal input bytes"))?;
        budget.bytes += count as u64;
        if line.len() + count > MAX_RECORD {
            return Err(Error::Limit("line bytes"));
        }
        line.extend_from_slice(&b[..count]);
        reader.consume(count);
        if eof || line.last() == Some(&b'\n') {
            let s =
                std::str::from_utf8(&line).map_err(|_| Error::Invalid("invalid signal UTF-8"))?;
            let s = if first {
                s.trim_start_matches('\u{feff}')
            } else {
                s
            };
            first = false;
            visit(s.trim(), budget)?;
            line.clear();
        }
        if eof {
            break;
        }
    }
    Ok(())
}
pub fn score(h: &Json, c: &Cancel) -> Result<Reply> {
    let max = h
        .get("maxBytes")
        .map(Json::unsigned)
        .transpose()?
        .unwrap_or(MAX_BYTES)
        .min(MAX_BYTES);
    let mut budget = Budget {
        remaining: max,
        ordinal: 0,
        bytes: 0,
        end: 0,
    };
    let mut tmp = Scratch::new()?;
    let mut moments = Vec::new();
    if let Some(p) = h.get("chatPath") {
        let mut tape = view::Tape::default();
        let mut sort = Sorter::default();
        scan(
            p.string().ok_or(Error::Invalid("chatPath"))?,
            &mut budget,
            c,
            |s, b| {
                if let Some(r) = parse::chat(s, b.ordinal, &mut tape)? {
                    let end = r.key.0;
                    b.add(r, end, &mut sort, &mut tmp)?;
                }
                Ok(())
            },
        )?;
        moments.extend(windows::score(
            sort.finish(&mut tmp, c)?,
            false,
            &mut tmp,
            c,
        )?);
    }
    if let Some(paths) = h.get("captionPaths") {
        let paths = paths.array().ok_or(Error::Invalid("captionPaths"))?;
        if paths.len() > 64 {
            return Err(Error::Limit("caption files"));
        }
        let mut sort = Sorter::default();
        for p in paths {
            let mut block = String::new();
            let mut visit = |s: &str, b: &mut Budget| -> Result<()> {
                if s.is_empty() {
                    if let Some((r, end)) = parse::cue(&block, b.ordinal) {
                        b.add(r, end, &mut sort, &mut tmp)?;
                    }
                    block.clear();
                } else {
                    if block.len() + s.len() + 1 > MAX_RECORD {
                        return Err(Error::Limit("cue bytes"));
                    }
                    block.push_str(s);
                    block.push('\n');
                }
                Ok(())
            };
            scan(
                p.string().ok_or(Error::Invalid("caption path"))?,
                &mut budget,
                c,
                &mut visit,
            )?;
            visit("", &mut budget)?;
        }
        moments.extend(windows::score(
            sort.finish(&mut tmp, c)?,
            true,
            &mut tmp,
            c,
        )?);
    }
    let status = if moments.is_empty() {
        "no_signals"
    } else {
        "ok"
    };
    let fields = format!(
        r#","endTick":"{}","bytesRead":{},"eventCount":{},"moments":[{}]"#,
        budget.end,
        budget.bytes,
        budget.ordinal,
        moments.join(",")
    );
    Ok(Reply {
        status,
        fields,
        payload: vec![],
    })
}
