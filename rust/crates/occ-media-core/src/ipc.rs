use crate::json::{self, Json, quote};
use crate::{Cancel, Error, Reply, Result, chat, check, directory, gop, pcm, rgba};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, atomic::Ordering, mpsc};

pub const MAX_FRAME: usize = 64 << 20;
const MAX_HEADER: usize = 256 << 10;
const OPS: &str = r#"["scoreHighlights","pcmPeaks","directoryIndex","gopIndex","rgba"]"#;
pub struct Frame {
    pub header: Json,
    pub data: Vec<u8>,
}
fn sizes(h: usize, p: usize) -> Result<()> {
    if h == 0 || h > MAX_HEADER || h as u64 + p as u64 + 8 > MAX_FRAME as u64 {
        return Err(Error::Invalid("invalid frame length"));
    }
    Ok(())
}
pub fn frame(r: &mut impl Read) -> Result<Option<Frame>> {
    let mut sizes_le = [0u8; 8];
    loop {
        match r.read(&mut sizes_le[..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => (),
            Err(e) => return Err(e.into()),
        }
    }
    r.read_exact(&mut sizes_le[1..])?;
    let n = |s: &[u8]| u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as usize;
    let (h, p) = (n(&sizes_le[..4]), n(&sizes_le[4..]));
    sizes(h, p)?;
    let mut bytes = vec![0; h];
    r.read_exact(&mut bytes)?;
    let header = json::parse(&bytes)?;
    if header.fields().is_none() {
        return Err(Error::Invalid("header must be a JSON object"));
    }
    let mut data = Vec::new();
    r.take(p as u64).read_to_end(&mut data)?;
    if data.len() != p {
        return Err(Error::Invalid("truncated payload"));
    }
    Ok(Some(Frame { header, data }))
}
fn send(w: &mut impl Write, header: &str, data: &[u8]) -> Result<()> {
    sizes(header.len(), data.len())?;
    w.write_all(&(header.len() as u32).to_le_bytes())?;
    w.write_all(&(data.len() as u32).to_le_bytes())?;
    w.write_all(header.as_bytes())?;
    w.write_all(data)?;
    w.flush()?;
    Ok(())
}
fn error(w: &mut impl Write, id: &str, e: &Error) -> Result<()> {
    send(
        w,
        &format!(
            r#"{{"reqId":{id},"type":"error","code":"{}","message":{}}}"#,
            e.code(),
            quote(&e.to_string())
        ),
        &[],
    )
}
fn request_id(h: &Json) -> Result<String> {
    match h.get("reqId") {
        Some(Json::Str(s)) if !s.is_empty() && s.len() <= 128 => Ok(quote(s)),
        Some(n @ Json::Num(_)) if n.unsigned()? <= 9_007_199_254_740_991 => {
            Ok(n.unsigned()?.to_string())
        }
        _ => Err(Error::Invalid("missing or invalid reqId")),
    }
}
fn run(Frame { header: h, data }: Frame, cancel: &Cancel) -> Result<Reply> {
    check(cancel)?;
    let op = h.text("op")?;
    if !data.is_empty() && !matches!(op, "pcmPeaks" | "rgba") {
        return Err(Error::Invalid("unexpected payload"));
    }
    match op {
        "scoreHighlights" => chat::score(&h, cancel),
        "pcmPeaks" => pcm::peaks(&h, &data, cancel),
        "directoryIndex" => directory::index(&h, cancel),
        "gopIndex" => gop::index(&h, cancel),
        "rgba" => rgba::process(&h, &data, cancel),
        _ => Err(Error::Unsupported("unknown op")),
    }
}
struct Output<W> {
    w: W,
    active: Option<(String, Arc<Cancel>)>,
}
// One worker and no work backlog. The reader stays available to acknowledge cancel.
// Holding the same lock for ack and terminal reply makes "active":true a guarantee:
// it is followed by a cancelled terminal reply, never a late success.
pub fn serve(mut r: impl Read, w: impl Write + Send) -> Result<()> {
    let output = Mutex::new(Output { w, active: None });
    let locked = || {
        output
            .lock()
            .map_err(|_| Error::Invalid("worker unavailable"))
    };
    std::thread::scope(|s| {
        let (tx, rx) = mpsc::sync_channel::<(String, Arc<Cancel>, Frame)>(1);
        let worker = s.spawn(move || -> Result<()> {
            for (id, cancel, f) in rx {
                let reply = run(f, &cancel);
                let mut out = locked()?;
                match check(&cancel).and(reply) {
                    Ok(v) => send(
                        &mut out.w,
                        &format!(
                            r#"{{"reqId":{id},"type":"result","status":"{}"{}}}"#,
                            v.status, v.fields
                        ),
                        &v.payload,
                    )?,
                    Err(e) => error(&mut out.w, &id, &e)?,
                }
                out.active = None;
            }
            Ok(())
        });
        let session = (|| {
            let mut ready = false;
            while let Some(f) = frame(&mut r)? {
                let id = request_id(&f.header)?;
                let mut out = locked()?;
                match f.header.text("op")? {
                    "handshake" => {
                        if !f.data.is_empty()
                            || f.header
                                .get("version")
                                .map(Json::unsigned)
                                .transpose()?
                                .unwrap_or(1)
                                != 1
                        {
                            error(
                                &mut out.w,
                                &id,
                                &Error::Unsupported("expected handshake version 1 with no payload"),
                            )?;
                        } else {
                            ready = true;
                            send(
                                &mut out.w,
                                &format!(
                                    r#"{{"reqId":{id},"type":"handshake","version":1,"maxFrameBytes":{MAX_FRAME},"ops":{OPS}}}"#
                                ),
                                &[],
                            )?;
                        }
                    }
                    _ if !ready => error(&mut out.w, &id, &Error::Invalid("handshake required"))?,
                    "cancel" if f.data.is_empty() => {
                        let active = out.active.as_ref().is_some_and(|(job, c)| {
                            if job != &id {
                                return false;
                            }
                            c.store(true, Ordering::Relaxed);
                            true
                        });
                        send(
                            &mut out.w,
                            &format!(r#"{{"reqId":{id},"type":"cancel_ack","active":{active}}}"#),
                            &[],
                        )?;
                    }
                    _ if out.active.is_some() => {
                        error(&mut out.w, &id, &Error::Invalid("worker busy"))?
                    }
                    _ => {
                        let cancel = Arc::new(Cancel::new(false));
                        out.active = Some((id.clone(), cancel.clone()));
                        tx.send((id, cancel, f))
                            .map_err(|_| Error::Invalid("worker stopped"))?;
                    }
                }
            }
            Ok(())
        })();
        if session.is_err() {
            if let Some((_, c)) = &locked()?.active {
                c.store(true, Ordering::Relaxed);
            }
        }
        drop(tx);
        worker
            .join()
            .map_err(|_| Error::Invalid("worker panicked"))??;
        session
    })
}
