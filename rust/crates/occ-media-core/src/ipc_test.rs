use super::ipc::frame;
use super::json::{parse, quote};
use std::io::{self, Read};

struct Single<R>(R);
impl<R: Read> Read for Single<R> {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        let n = b.len().min(1);
        self.0.read(&mut b[..n])
    }
}
#[test]
fn reassembles_124_frames_split_at_every_byte() {
    let mut wire = vec![];
    for i in 0..124 {
        let h = format!(r#"{{"reqId":{i},"op":"pcmPeaks","samplesPerBin":1}}"#);
        wire.extend((h.len() as u32).to_le_bytes());
        wire.extend((i as u32).to_le_bytes());
        wire.extend(h.bytes());
        wire.extend(std::iter::repeat_n(i as u8, i));
    }
    let mut reader = Single(wire.as_slice());
    for i in 0..124 {
        let f = frame(&mut reader).unwrap().unwrap();
        assert_eq!(f.header.size("reqId").unwrap(), i);
        assert_eq!(f.data, vec![i as u8; i]);
    }
    assert!(frame(&mut reader).unwrap().is_none());
}
#[test]
fn json_paths_surrogates_controls_and_invalid_tokens() {
    let h = parse(br#"{"p":"C:\\x\/\uD83C\uDFAC\u0001","b":[1e-2,true,false,null]}"#).unwrap();
    let s = h.text("p").unwrap();
    assert_eq!(s, "C:\\x/🎬\u{1}");
    assert_eq!(parse(quote(s).as_bytes()).unwrap().string(), Some(s));
    for bad in [
        r#"{"p":00}"#,
        r#"{"p":"\uD800"}"#,
        r#"{"p":1E}"#,
        r#"{"p":1}tail"#,
        r#"[3,]"#,
    ] {
        assert!(parse(bad.as_bytes()).is_err(), "{bad}");
    }
    assert!(parse("[".repeat(65536).as_bytes()).is_err());
}
