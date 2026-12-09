use std::collections::hash_map::RandomState;
use std::fs::{self, File};
use std::hash::BuildHasher;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

const HELLO: &str = r#"{"op":"handshake","reqId":0,"version":1}"#;
struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "occ-wire-test-{:016x}",
            RandomState::new().hash_one(0u32)
        ));
        fs::create_dir(&p).unwrap();
        Self(p)
    }
    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn qp(p: &Path) -> String {
    format!("{:?}", p.to_str().unwrap())
}
fn frame(h: &str, b: &[u8]) -> Vec<u8> {
    let mut v = (h.len() as u32).to_le_bytes().to_vec();
    v.extend((b.len() as u32).to_le_bytes());
    v.extend(h.bytes());
    v.extend(b);
    v
}
fn call(input: &[u8], tmp: Option<&Path>) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_occ-media-core"));
    if let Some(tmp) = tmp {
        for k in ["TMP", "TEMP", "TMPDIR"] {
            cmd.env(k, tmp);
        }
    }
    let mut p = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    p.stdin.take().unwrap().write_all(input).unwrap();
    p.wait_with_output().unwrap()
}
fn decode(mut bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut frames = Vec::new();
    while !bytes.is_empty() {
        assert!(bytes.len() >= 8, "stray stdout bytes");
        let n = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
        let p = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        assert!(n > 0 && bytes.len() >= 8 + n + p, "bad stdout frame");
        frames.push((
            String::from_utf8(bytes[8..8 + n].to_vec()).unwrap(),
            bytes[8 + n..8 + n + p].to_vec(),
        ));
        bytes = &bytes[8 + n + p..];
    }
    frames
}
fn request(h: &str, b: &[u8], tmp: &Temp) -> (String, Vec<u8>) {
    let wire = [frame(HELLO, &[]), frame(h, b)].concat();
    let result = call(&wire, Some(&tmp.0));
    assert!(result.status.success(), "{:?}", result.stderr);
    assert!(result.stderr.is_empty());
    let mut frames = decode(&result.stdout);
    assert_eq!(frames.len(), 2);
    assert!(frames[0].0.contains(r#""type":"handshake""#));
    frames.pop().unwrap()
}
#[test]
fn bad_lengths_partial_eof_and_bad_header_never_pollute_stdout() {
    let hello = call(&frame(HELLO, &[]), None).stdout;
    let mut combined = vec![];
    combined.extend(32u32.to_le_bytes());
    combined.extend(((64u32 << 20) - 39).to_le_bytes());
    let mut bad_json = frame("[3]", &[]);
    let mut truncated = frame(r#"{"op":"pcmPeaks","reqId":1}"#, &[1, 2]);
    truncated.pop();
    for bad in [
        vec![255; 8],
        vec![0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0],
        combined,
        vec![3, 0, 0],
        vec![2, 0, 0, 0, 0, 0, 0, 0, b'{'],
        truncated,
        std::mem::take(&mut bad_json),
        frame("{bad", &[]),
    ] {
        for prefix in [false, true] {
            let mut input = if prefix { frame(HELLO, &[]) } else { vec![] };
            input.extend(&bad);
            let result = call(&input, None);
            assert!(!result.status.success());
            assert!(String::from_utf8_lossy(&result.stderr).contains("occ-media-core:"));
            assert_eq!(result.stdout, if prefix { hello.as_slice() } else { &[] });
        }
    }
}
fn record(t: u64, text: &str) -> String {
    format!(
        r#"{{"replayChatItemAction":{{"videoOffsetTimeMsec":"{t}","actions":[{{"addChatItemAction":{{"item":{{"liveChatTextMessageRenderer":{{"message":{{"runs":[{{"text":"{text}"}}]}}}}}}}}}}]}}}}"#
    )
}
#[test]
fn bom_crlf_out_of_order_chat_vtt_srt_and_limit_distinction() {
    let tmp = Temp::new();
    let chat = tmp.path("stream.live_chat.json");
    fs::write(
        &chat,
        format!(
            "\u{feff}{}\r\n{{bad\r\n{}\r\n{}\r\n{}\r\n",
            record(120100, "second!!"),
            record(100, "first!!"),
            record(100, "third!!"),
            record(120000, "last!!")
        ),
    )
    .unwrap();
    let srt = tmp.path("a.srt");
    let vtt = tmp.path("b.vtt");
    fs::write(&srt,"\u{feff}2\r\n00:02:00,000 --> 00:02:01,500\r\nlate!\r\n\r\n1\r\n00:00:00,100 --> 00:00:02,400\r\n<b>early?</b>").unwrap();
    fs::write(
        &vtt,
        "WEBVTT\r\n\r\n00:00.100 --> 00:02.400 align:start\r\nsecond! &amp; hello",
    )
    .unwrap();
    let op = format!(
        r#"{{"op":"scoreHighlights","reqId":7,"chatPath":{},"captionPaths":[{},{}]}}"#,
        qp(&chat),
        qp(&srt),
        qp(&vtt)
    );
    let (s, _) = request(&op, &[], &tmp);
    for field in [
        r#""status":"ok""#,
        r#""eventCount":7"#,
        r#""samples":["first!!","third!!"]"#,
        r#""samples":["second!!","last!!"]"#,
        r#""atSeconds":2.1"#,
        r#""quote":"early?""#,
        r#""quote":"late!""#,
    ] {
        assert!(s.contains(field), "missing {field}: {s}");
    }
    let (s, _) = request(
        &op.replacen(r#""reqId":7"#, r#""reqId":7,"maxBytes":3"#, 1),
        &[],
        &tmp,
    );
    assert!(s.contains(r#""code":"limit_reached""#));
    assert!(!s.contains("no_signals"));
    fs::write(&chat, record(0, "plain")).unwrap();
    let simple = format!(
        r#"{{"op":"scoreHighlights","reqId":1,"chatPath":{}}}"#,
        qp(&chat)
    );
    assert!(
        request(&simple, &[], &tmp)
            .0
            .contains(r#""status":"no_signals""#)
    );
    fs::write(&chat, vec![b'X'; (256 << 10) + 1]).unwrap();
    assert!(request(&simple, &[], &tmp).0.contains("limit_reached"));
}
#[test]
fn streams_64_mib_in_multi_pass_runs_with_dense_ties_and_cancel_ack() {
    let tmp = Temp::new();
    let path = tmp.path("large.live_chat.json");
    // Exactly 32,768 * 2048 bytes. Each line is valid chat, not synthetic blank padding.
    let mut w = BufWriter::new(File::create(&path).unwrap());
    for i in 0..32768 {
        let event = record(
            if i % 2 == 0 { 120000 } else { 0 },
            &format!("msg{:05}!!", i),
        );
        let mut line = br#"{"context":""#.to_vec();
        line.resize(2048 - event.len() - 2, b'x');
        line.extend(b"\",");
        line.extend(&event.as_bytes()[1..]);
        line.push(b'\n');
        assert_eq!(line.len(), 2048);
        w.write_all(&line).unwrap();
    }
    w.flush().unwrap();
    drop(w);
    assert_eq!(fs::metadata(&path).unwrap().len(), 64 << 20);
    let op = format!(
        r#"{{"op":"scoreHighlights","reqId":9,"chatPath":{}}}"#,
        qp(&path)
    );
    let (s, _) = request(&op, &[], &tmp);
    for field in [
        r#""eventCount":32768"#,
        r#""bytesRead":67108864"#,
        r#""chatCount":16384"#,
        r#""samples":["msg00001!!","msg00003!!","msg00005!!"]"#,
        r#""samples":["msg00000!!","msg00002!!","msg00004!!"]"#,
    ] {
        assert!(s.contains(field), "missing {field}: {s}");
    }
    let mut child = Command::new(env!("CARGO_BIN_EXE_occ-media-core"))
        .env("TMP", &tmp.0)
        .env("TEMP", &tmp.0)
        .env("TMPDIR", &tmp.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(&[frame(HELLO, &[]), frame(&op, &[])].concat())
        .unwrap();
    // Synchronize on a real spill; an ack before the worker started would not
    // exercise cleanup of live files on Windows.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        let spilling = fs::read_dir(&tmp.0).unwrap().flatten().any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("occ-media-core-")
                && fs::read_dir(e.path()).is_ok_and(|mut entries| entries.next().is_some())
        });
        if spilling {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "worker did not spill");
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    stdin
        .write_all(&frame(r#"{"op":"cancel","reqId":9}"#, &[]))
        .unwrap();
    drop(stdin);
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    assert!(result.stderr.is_empty());
    let f = decode(&result.stdout);
    assert_eq!(f.len(), 3);
    assert!(f[1].0.contains(r#""type":"cancel_ack","active":true"#));
    assert!(f[2].0.contains(r#""code":"cancelled""#));
    assert!(f.iter().all(|(_, b)| b.is_empty()));
    assert_eq!(
        fs::read_dir(&tmp.0).unwrap().count(),
        1,
        "leaked spill after success/cancel"
    );
    let cancelled = call(
        &[
            frame(HELLO, &[]),
            frame(r#"{"op":"cancel","reqId":9}"#, &[]),
        ]
        .concat(),
        None,
    );
    assert!(
        decode(&cancelled.stdout)[1]
            .0
            .contains(r#""type":"cancel_ack","active":false"#)
    );
}
#[test]
fn directory_matches_tree_and_ignores_directory_links_including_root() {
    let tmp = Temp::new();
    let root = tmp.path("root");
    let outside = tmp.path("outside");
    let sub = root.join("sub");
    fs::create_dir_all(&sub).unwrap();
    fs::create_dir(&outside).unwrap();
    for p in [
        outside.join("not-allowed.mp4"),
        sub.join("b.mp3"),
        root.join("a.PNG"),
        root.join("c.txt"),
    ] {
        fs::write(p, b".").unwrap();
    }
    let link = root.join("linked");
    #[cfg(windows)]
    {
        let out = Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .unwrap();
        assert!(out.status.success(), "{:?}", out.stderr);
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, &link).unwrap();
    }
    let op = |p: &Path, only: bool| {
        format!(
            r#"{{"op":"directoryIndex","reqId":2,"path":{},"mediaOnly":{only}}}"#,
            qp(p)
        )
    };
    let (s, b) = request(&op(&root, false), &[], &tmp);
    assert!(s.contains(r#""mediaFiles":2"#), "{s}");
    let dirs = [root.join("a.PNG"), root.join("c.txt"), sub.join("b.mp3")];
    let rows = dirs
        .iter()
        .map(|p| {
            format!(
                r#"{{"path":{},"name":{:?}}}"#,
                qp(p),
                p.file_name().unwrap().to_str().unwrap()
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(b, format!("[{}]", rows.join(",")).as_bytes());
    assert_eq!(
        request(&op(&root, true), &[], &tmp).1,
        format!("[{},{}]", rows[0], rows[2]).as_bytes()
    );
    assert_eq!(request(&op(&link, false), &[], &tmp).1, b"[]");
}
#[test]
fn rgba_half_white_and_premultiplied_transparent_resize() {
    let tmp = Temp::new();
    let over = r#"{"op":"rgba","reqId":1,"width":1,"height":1,"mode":"over","opacity":0.5}"#;
    assert_eq!(
        request(over, &[0, 0, 0, 255, 255, 255, 255, 255], &tmp).1,
        [188, 188, 188, 255]
    );
    assert_eq!(
        request(
            &over.replace("over", "crossDissolve"),
            &[255, 0, 0, 0, 0, 0, 255, 255],
            &tmp
        )
        .1,
        [0, 0, 255, 128]
    );
    let resize = r#"{"op":"rgba","reqId":1,"width":2,"height":1,"outWidth":1,"outHeight":1,"mode":"resize"}"#;
    assert_eq!(
        request(resize, &[255, 0, 0, 0, 0, 0, 255, 255], &tmp).1,
        [0, 0, 255, 128]
    );
    assert!(
        request(
            &over.replace(r#""width":1"#, r#""width":4294967295"#),
            &[],
            &tmp
        )
        .0
        .contains("limit_reached")
    );
    let pcm = r#"{"op":"pcmPeaks","reqId":1,"samplesPerBin":2}"#;
    assert_eq!(
        request(pcm, &[0, 128, 5, 0, 0, 64], &tmp).1,
        [232, 3, 244, 1]
    );
    assert!(request(pcm, &[0], &tmp).0.contains("invalid_input"));
}
