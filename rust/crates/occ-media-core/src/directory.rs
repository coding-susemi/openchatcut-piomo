use crate::{
    Cancel, Error, Reply, Result, check,
    json::{Json, quote},
};
use std::fs::{self, File, Metadata};
use std::path::{Component, Path, PathBuf};

fn link(m: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return true;
        } // all reparse points, including junctions
    }
    m.file_type().is_symlink()
}
struct Dir {
    _handle: File,
    entries: PathBuf,
}
fn pin(p: &Path) -> Result<Option<Dir>> {
    let before = fs::symlink_metadata(p)?;
    if link(&before) {
        return Ok(None);
    }
    if !before.is_dir() {
        return Err(Error::Invalid("expected directory"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // BACKUP_SEMANTICS | OPEN_REPARSE_POINT; deny writes/deletes while
        // enumerating. Keep every ancestor pinned, not just the final component.
        let handle = File::options()
            .access_mode(0x80)
            .share_mode(1)
            .custom_flags(0x02000000 | 0x00200000)
            .open(p)?;
        let now = handle.metadata()?;
        if link(&now) || !now.is_dir() {
            return Ok(None);
        }
        Ok(Some(Dir {
            _handle: handle,
            entries: p.to_owned(),
        }))
    }
    #[cfg(unix)]
    {
        use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
        let handle = File::open(p.join("."))?;
        let now = handle.metadata()?;
        if (now.dev(), now.ino()) != (before.dev(), before.ino()) || !now.is_dir() {
            return Err(Error::Invalid("directory changed during scan"));
        }
        // Resolve descendants relative to this exact inode even if its path moves.
        let fds = if cfg!(target_os = "linux") {
            "/proc/self/fd"
        } else {
            "/dev/fd"
        };
        let entries = Path::new(fds).join(handle.as_raw_fd().to_string());
        Ok(Some(Dir {
            _handle: handle,
            entries,
        }))
    }
}
fn media(name: &Path) -> bool {
    name.extension().and_then(|s| s.to_str()).is_some_and(|s| {
        matches!(
            &*s.to_ascii_lowercase(),
            "mp4"
                | "m4v"
                | "mov"
                | "webm"
                | "jpg"
                | "jpeg"
                | "png"
                | "webp"
                | "avif"
                | "heic"
                | "heif"
                | "mp3"
                | "wav"
                | "m4a"
                | "aac"
                | "ogg"
                | "opus"
                | "flac"
                | "gif"
                | "svg"
        )
    })
}
#[derive(Default)]
struct Index {
    entries: u32,
    media: u32,
    bytes: usize,
    // First tuple member sorts unescaped UTF-8, not its JSON representation.
    rows: Vec<(String, String)>,
}
impl Index {
    fn walk(
        &mut self,
        dir: &Dir,
        logical: &Path,
        depth: u32,
        only: bool,
        c: &Cancel,
    ) -> Result<()> {
        for entry in fs::read_dir(&dir.entries)? {
            check(c)?;
            self.entries += 1;
            if self.entries > 50_000 {
                return Err(Error::Limit("directory entries"));
            }
            let entry = entry?;
            let p = entry.path();
            let m = fs::symlink_metadata(&p)?;
            if link(&m) {
                continue;
            }
            let name = entry.file_name();
            let path = logical.join(&name);
            if m.is_dir() {
                if depth >= 32 {
                    return Err(Error::Limit("directory depth"));
                }
                if let Some(child) = pin(&p)? {
                    self.walk(&child, &path, depth + 1, only, c)?;
                }
            } else if m.is_file() {
                if media(Path::new(&name)) {
                    self.media += 1;
                    if self.media > 10_000 {
                        return Err(Error::Limit("media files"));
                    }
                } else if only {
                    continue;
                }
                let s = path
                    .to_str()
                    .ok_or(Error::Unsupported("non-UTF-8 file path"))?;
                let n = name.to_str().ok_or(Error::Unsupported("non-UTF-8 name"))?;
                let row = format!(r#"{{"path":{},"name":{}}}"#, quote(s), quote(n));
                self.bytes += row.len() + 1;
                if self.bytes > 24 << 20 {
                    return Err(Error::Limit("directory reply bytes"));
                }
                self.rows.push((s.to_owned(), row));
            }
        }
        Ok(())
    }
}
pub fn index(h: &Json, c: &Cancel) -> Result<Reply> {
    let root = std::path::absolute(h.text("path")?)?;
    if root.components().any(|x| matches!(x, Component::ParentDir)) {
        return Err(Error::Invalid("directory path contains '..'"));
    }
    let only = h.flag("mediaOnly")?;
    let mut chain: Vec<Dir> = vec![];
    let mut idx = Index::default();
    let ancestors: Vec<_> = root.ancestors().collect();
    if ancestors.len() > 256 {
        return Err(Error::Limit("root path depth"));
    }
    for path in ancestors.into_iter().rev() {
        check(c)?;
        let p = chain
            .last()
            .and_then(|d| path.file_name().map(|n| d.entries.join(n)));
        match pin(p.as_deref().unwrap_or(path))? {
            Some(d) => chain.push(d),
            None => {
                chain.clear();
                break;
            }
        }
    }
    if let Some(dir) = chain.last() {
        idx.walk(dir, &root, 0, only, c)?;
    }
    idx.rows.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let mut out = Vec::with_capacity(idx.bytes + 2);
    out.push(b'[');
    for (i, (_, row)) in idx.rows.into_iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend(row.bytes());
    }
    out.push(b']');
    Ok(Reply::ok(
        format!(
            r#","scannedEntries":{},"mediaFiles":{},"format":"json""#,
            idx.entries, idx.media
        ),
        out,
    ))
}
