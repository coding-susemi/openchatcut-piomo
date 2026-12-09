//! External merge sort. Limit both records per run and simultaneous readers;
//! a dense 15-second input window is never buffered.
use crate::{Cancel, Error, Result, check};
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::fs::{self, File};
use std::hash::{BuildHasher, RandomState};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

pub const RUN: usize = 2048;
const FAN_IN: usize = 8;
const MAX_RUNS: usize = 1024;
#[derive(Clone, Default, Debug)]
pub struct Record {
    pub key: (i64, u64), // event: (tick, inputOrdinal); window: (-score, startTick)
    pub weight: u32,
    pub rank: u32,
    pub flags: u8,
    pub text: String, // only the display excerpt, not the original message
}
impl Record {
    fn write(&self, w: &mut impl Write) -> Result<()> {
        w.write_all(&self.key.0.to_le_bytes())?;
        w.write_all(&self.key.1.to_le_bytes())?;
        w.write_all(&self.weight.to_le_bytes())?;
        w.write_all(&self.rank.to_le_bytes())?;
        w.write_all(&[self.flags])?;
        w.write_all(&(self.text.len() as u16).to_le_bytes())?;
        w.write_all(self.text.as_bytes())?;
        Ok(())
    }
    fn read(r: &mut impl BufRead) -> Result<Option<Self>> {
        if r.fill_buf()?.is_empty() {
            return Ok(None);
        }
        fn next<const N: usize>(r: &mut impl Read) -> Result<[u8; N]> {
            let mut b = [0; N];
            r.read_exact(&mut b)?;
            Ok(b)
        }
        let key = (i64::from_le_bytes(next(r)?), u64::from_le_bytes(next(r)?));
        let weight = u32::from_le_bytes(next(r)?);
        let rank = u32::from_le_bytes(next(r)?);
        let flags = next::<1>(r)?[0];
        let len = u16::from_le_bytes(next(r)?) as usize;
        if len > 640 {
            return Err(Error::Invalid("invalid spill excerpt length"));
        }
        let mut bytes = vec![0; len];
        r.read_exact(&mut bytes)?;
        let text = String::from_utf8(bytes).map_err(|_| Error::Invalid("corrupt spill excerpt"))?;
        Ok(Some(Self {
            key,
            weight,
            rank,
            flags,
            text,
        }))
    }
}
pub struct Scratch {
    root: PathBuf,
    seq: u32,
}
impl Scratch {
    pub fn new() -> Result<Self> {
        let token = RandomState::new().hash_one(std::process::id());
        let root = std::env::temp_dir().join(format!("occ-media-core-{token:016x}"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&root)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(&root)?;
        Ok(Self { root, seq: 0 })
    }
    fn writer(&mut self) -> Result<(PathBuf, BufWriter<File>)> {
        self.seq += 1;
        let path = self.root.join(self.seq.to_string());
        let writer = BufWriter::new(File::create_new(&path)?);
        Ok((path, writer))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.root) {
            eprintln!("occ-media-core: spill cleanup: {e}");
        }
    }
}
type Records<'a> = Box<dyn Iterator<Item = Result<Record>> + 'a>;
fn disk(path: &Path) -> Result<Records<'static>> {
    let mut r = BufReader::new(File::open(path)?);
    Ok(Box::new(std::iter::from_fn(move || {
        Record::read(&mut r).transpose()
    })))
}
pub enum Sorted {
    Memory(Vec<Record>),
    Disk(PathBuf),
    OrderedRuns(Vec<PathBuf>),
}
impl Sorted {
    pub fn iter(&self) -> Result<Records<'_>> {
        match self {
            Self::Memory(v) => Ok(Box::new(v.iter().cloned().map(Ok))),
            Self::Disk(p) => disk(p),
            Self::OrderedRuns(paths) => {
                let mut paths = paths.iter();
                let mut current: Option<Records<'static>> = None;
                Ok(Box::new(std::iter::from_fn(move || {
                    loop {
                        if let Some(r) = current.as_mut().and_then(|s| s.next()) {
                            return Some(r);
                        }
                        current = match disk(paths.next()?) {
                            Ok(reader) => Some(reader),
                            Err(e) => return Some(Err(e)),
                        };
                    }
                })))
            }
        }
    }
}
#[derive(Default)]
pub struct Sorter {
    records: Vec<Record>,
    paths: Vec<PathBuf>,
    last_key: Option<(i64, u64)>,
    disordered: bool,
}
impl Sorter {
    fn flush(&mut self, tmp: &mut Scratch) -> Result<()> {
        if self.paths.len() >= MAX_RUNS {
            return Err(Error::Limit("sorted runs"));
        }
        let (p, mut w) = tmp.writer()?;
        if self.disordered {
            self.records.sort_unstable_by_key(|r| r.key);
        }
        for r in self.records.drain(..) {
            r.write(&mut w)?;
        }
        w.flush()?;
        self.paths.push(p);
        Ok(())
    }
    pub fn push(&mut self, r: Record, tmp: &mut Scratch) -> Result<()> {
        if self.records.len() == RUN {
            self.flush(tmp)?;
        }
        self.disordered |= self.last_key.is_some_and(|prev| prev > r.key);
        self.last_key = Some(r.key);
        self.records.push(r);
        Ok(())
    }
    pub fn finish(mut self, tmp: &mut Scratch, c: &Cancel) -> Result<Sorted> {
        if self.paths.is_empty() {
            if self.disordered {
                self.records.sort_unstable_by_key(|r| r.key);
            }
            return Ok(Sorted::Memory(self.records));
        }
        if !self.records.is_empty() {
            self.flush(tmp)?;
        }
        // This invariant includes run boundaries. Consumers can replay ordered
        // runs sequentially without reading/writing N extra merge passes.
        if !self.disordered {
            return Ok(Sorted::OrderedRuns(self.paths));
        }
        while self.paths.len() > 1 {
            let mut next = Vec::new();
            for group in self.paths.chunks(FAN_IN) {
                check(c)?;
                if group.len() == 1 {
                    next.push(group[0].clone());
                    continue;
                }
                let (path, mut writer) = tmp.writer()?;
                {
                    let mut streams = group.iter().map(|p| disk(p)).collect::<Result<Vec<_>>>()?;
                    let mut heap = BinaryHeap::new();
                    let mut heads = vec![None; group.len()];
                    for (i, s) in streams.iter_mut().enumerate() {
                        if let Some(r) = s.next().transpose()? {
                            heap.push(Reverse((r.key, i)));
                            heads[i] = Some(r);
                        }
                    }
                    while let Some(Reverse((_, i))) = heap.pop() {
                        check(c)?;
                        heads[i]
                            .take()
                            .ok_or(Error::Invalid("missing spill head"))?
                            .write(&mut writer)?;
                        if let Some(r) = streams[i].next().transpose()? {
                            heap.push(Reverse((r.key, i)));
                            heads[i] = Some(r);
                        }
                    }
                    writer.flush()?;
                }
                for p in group {
                    fs::remove_file(p)?;
                }
                next.push(path);
            }
            self.paths = next;
        }
        Ok(Sorted::Disk(
            self.paths.pop().ok_or(Error::Invalid("missing spill"))?,
        ))
    }
}
