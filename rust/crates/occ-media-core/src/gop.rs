//! Classic MP4 video sample tables. Seek over mdat; never scan compressed media.
use crate::{Cancel, Error, Reply, Result, check, json::Json};
use occ_time::TICKS_PER_SECOND;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
#[cfg(test)]
#[path = "gop_test.rs"]
mod tests;

const BAD: Error = Error::Invalid("invalid MP4 sample table or atom extent");
const MAX_MOOV: usize = 32 << 20;
const MAX_SAMPLES: usize = 1_000_000;
fn be<const N: usize>(s: &[u8], at: usize) -> Result<[u8; N]> {
    s.get(at..at + N).ok_or(BAD)?.try_into().map_err(|_| BAD)
}
fn u32at(s: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_be_bytes(be(s, at)?))
}
fn u64at(s: &[u8], at: usize) -> Result<u64> {
    Ok(u64::from_be_bytes(be(s, at)?))
}
fn extent(bytes: &[u8], available: u64) -> Result<(usize, u64)> {
    let (header, len) = match u32at(bytes, 0)? {
        0 => (8, available),
        1 => (16, u64at(bytes, 8)?),
        n => (8, u64::from(n)),
    };
    if len < header as u64 || len > available {
        return Err(BAD);
    }
    Ok((header, len))
}
type Atom<'a> = ([u8; 4], &'a [u8]);
fn children(mut bytes: &[u8]) -> Result<Vec<Atom<'_>>> {
    let mut out = Vec::new();
    while !bytes.is_empty() {
        if out.len() >= 16_384 {
            return Err(Error::Limit("MP4 atom count"));
        }
        let (h, n) = extent(bytes, bytes.len() as u64)?;
        out.push((be(bytes, 4)?, &bytes[h..n as usize]));
        bytes = &bytes[n as usize..];
    }
    Ok(out)
}
fn atom<'a>(atoms: &[Atom<'a>], name: &[u8; 4]) -> Result<Option<&'a [u8]>> {
    let mut it = atoms.iter().filter(|(k, _)| k == name);
    let a = it.next().map(|a| a.1);
    if it.next().is_some() {
        return Err(BAD);
    }
    Ok(a)
}
fn must<'a>(atoms: &[Atom<'a>], name: &[u8; 4]) -> Result<&'a [u8]> {
    atom(atoms, name)?.ok_or(BAD)
}
fn scale(bytes: &[u8]) -> Result<i128> {
    let n = u32at(
        bytes,
        match bytes.first() {
            Some(0) => 12,
            Some(1) => 20,
            _ => return Err(BAD),
        },
    )?;
    if n == 0 { Err(BAD) } else { Ok(i128::from(n)) }
}
fn table(bytes: &[u8], width: usize) -> Result<std::slice::ChunksExact<'_, u8>> {
    let n = u32at(bytes, 4)? as usize;
    if n > MAX_SAMPLES {
        return Err(Error::Limit("MP4 table count"));
    }
    if bytes.len() != 8 + n * width {
        return Err(BAD);
    }
    Ok(bytes[8..].chunks_exact(width))
}
#[derive(Default)]
struct Edit {
    empty: i128,
    media: i128,
    duration: Option<i128>,
}
fn edit(trak: &[Atom]) -> Result<Edit> {
    let mut e = Edit::default();
    let Some(edts) = atom(trak, b"edts")? else {
        return Ok(e);
    };
    let bytes = must(&children(edts)?, b"elst")?;
    let width = match bytes.first() {
        Some(0) => 12,
        Some(1) => 20,
        _ => return Err(BAD),
    };
    let rows = table(bytes, width)?;
    if rows.len() == 0 || rows.len() > 2 {
        return Err(Error::Unsupported("complex edit list"));
    }
    for (i, row) in rows.enumerate() {
        let (length, media) = if width == 12 {
            (
                u32at(row, 0)? as i128,
                i32::from_be_bytes(be(row, 4)?) as i128,
            )
        } else {
            (
                u64at(row, 0)? as i128,
                i64::from_be_bytes(be(row, 8)?) as i128,
            )
        };
        if u32at(row, width - 4)? != 65536 || e.duration.is_some() {
            return Err(Error::Unsupported("non-unit or repeated edit"));
        }
        if media == -1 && i == 0 {
            e.empty = length;
        } else if media >= 0 {
            e.media = media;
            e.duration = Some(length);
        } else {
            return Err(Error::Unsupported("nonlinear edit list"));
        }
    }
    if e.duration.is_none() {
        return Err(Error::Unsupported("empty video edit"));
    }
    Ok(e)
}
fn times(stbl: &[Atom], c: &Cancel) -> Result<Vec<(i64, bool)>> {
    let stts = must(stbl, b"stts")?;
    if stts.first() != Some(&0) {
        return Err(BAD);
    }
    let mut out = Vec::new();
    let mut dts = 0i64;
    for run in table(stts, 8)? {
        check(c)?;
        let count = u32at(run, 0)? as usize;
        let delta = i64::from(u32at(run, 4)?);
        if count == 0 || delta == 0 {
            return Err(BAD);
        }
        if count > MAX_SAMPLES - out.len() {
            return Err(Error::Limit("video samples"));
        }
        for _ in 0..count {
            out.push((dts, false));
            dts += delta;
        }
    }
    if out.is_empty() {
        return Err(Error::Unsupported("empty or fragmented video"));
    }
    if let Some(sz) = atom(stbl, b"stsz")?.or(atom(stbl, b"stz2")?) {
        if u32at(sz, 8)? as usize != out.len() {
            return Err(BAD);
        }
    }
    if let Some(ctts) = atom(stbl, b"ctts")? {
        let ver = *ctts.first().ok_or(BAD)?;
        if ver > 1 {
            return Err(BAD);
        }
        let mut pos = 0;
        for run in table(ctts, 8)? {
            check(c)?;
            let n = u32at(run, 0)? as usize;
            if n == 0 || n > out.len() - pos {
                return Err(BAD);
            }
            let raw = u32at(run, 4)?;
            let offset = if ver == 0 {
                i64::from(raw)
            } else {
                i64::from(raw as i32)
            };
            for (pts, _) in &mut out[pos..pos + n] {
                *pts += offset;
            }
            pos += n;
        }
        if pos != out.len() {
            return Err(BAD);
        }
    }
    if let Some(stss) = atom(stbl, b"stss")? {
        if stss.first() != Some(&0) {
            return Err(BAD);
        }
        let mut prev = 0;
        for row in table(stss, 4)? {
            check(c)?;
            let n = u32at(row, 0)? as usize;
            if n <= prev || n > out.len() {
                return Err(BAD);
            }
            prev = n;
            out[n - 1].1 = true;
        }
    } else {
        for x in &mut out {
            x.1 = true;
        }
    }
    Ok(out)
}
fn track(moov: &[u8], c: &Cancel) -> Result<Reply> {
    let movie = children(moov)?;
    if atom(&movie, b"mvex")?.is_some() {
        return Err(Error::Unsupported("fragmented MP4"));
    }
    let movie_scale = scale(must(&movie, b"mvhd")?)?;
    for (_, track) in movie.iter().filter(|(k, _)| k == b"trak") {
        check(c)?;
        let trak = children(track)?;
        let mdia = children(must(&trak, b"mdia")?)?;
        if must(&mdia, b"hdlr")?.get(8..12) != Some(b"vide") {
            continue;
        }
        let scale = scale(must(&mdia, b"mdhd")?)?;
        let e = edit(&trak)?;
        let minf = children(must(&mdia, b"minf")?)?;
        let stbl = children(must(&minf, b"stbl")?)?;
        let mut rows = Vec::new();
        let den = scale * movie_scale;
        for (i, (pts, key)) in times(&stbl, c)?.into_iter().enumerate() {
            check(c)?;
            let rel = (i128::from(pts) - e.media) * movie_scale;
            if e.duration.is_some_and(|dur| rel < 0 || rel >= dur * scale) {
                continue;
            }
            let num = (rel + e.empty * scale)
                .checked_mul(i128::from(TICKS_PER_SECOND))
                .ok_or(BAD)?;
            let q = num.div_euclid(den) + i128::from(num.rem_euclid(den) * 2 >= den);
            let tick = i64::try_from(q).map_err(|_| Error::Limit("MP4 timestamp range"))?;
            rows.push((tick, i as u32 + 1, key));
        }
        if rows.is_empty() || !rows.iter().any(|x| x.2) {
            return Err(Error::Unsupported("no visible sync samples"));
        }
        rows.sort_unstable();
        let count = rows.len();
        let mut data = Vec::with_capacity(count * 12);
        for (tick, sample, key) in rows {
            data.extend(tick.to_le_bytes());
            data.extend((sample | ((key as u32) << 31)).to_le_bytes());
        }
        return Ok(Reply::ok(
            format!(
                r#","count":{count},"format":"tick64le-sample32le","ticksPerSecond":"{TICKS_PER_SECOND}""#
            ),
            data,
        ));
    }
    Err(Error::Unsupported("no video track"))
}
pub fn index(h: &Json, c: &Cancel) -> Result<Reply> {
    let mut file = File::open(h.text("path")?)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(Error::Invalid("expected regular MP4"));
    }
    let end = meta.len();
    let mut pos = 0;
    let mut count = 0;
    let mut moov = None;
    while pos < end {
        check(c)?;
        count += 1;
        if count > 65_536 {
            return Err(Error::Limit("top-level atoms"));
        }
        file.seek(SeekFrom::Start(pos))?;
        let mut b = [0; 16];
        file.read_exact(&mut b[..8])?;
        if u32at(&b, 0)? == 1 {
            file.read_exact(&mut b[8..])?;
        }
        let (header, size) = extent(&b, end - pos)?;
        match &b[4..8] {
            b"moof" => return Err(Error::Unsupported("fragmented MP4")),
            b"moov" => {
                if moov.is_some() {
                    return Err(BAD);
                }
                let n = size - header as u64;
                if n > MAX_MOOV as u64 {
                    return Err(Error::Limit("moov bytes"));
                }
                let mut bytes = vec![0; n as usize];
                for chunk in bytes.chunks_mut(64 << 10) {
                    check(c)?;
                    file.read_exact(chunk)?;
                }
                moov = Some(bytes);
            }
            _ => (),
        }
        pos += size;
    }
    track(
        moov.as_deref().ok_or(Error::Unsupported("missing moov"))?,
        c,
    )
}
