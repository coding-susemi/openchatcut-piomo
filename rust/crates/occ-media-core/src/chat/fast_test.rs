use super::parse;
use super::runs::{RUN, Record, Scratch, Sorter};
use super::view::Tape;
use crate::{Cancel, Error, json};

fn canonical(line: &str) -> crate::Result<Option<Record>> {
    match json::parse(line.as_bytes()) {
        Ok(v) => parse::extract(&v, 7),
        Err(Error::Invalid(_)) => Ok(None),
        Err(e) => Err(e),
    }
}

#[test]
fn token_tape_matches_full_reader_on_duplicate_keys_and_fallbacks() {
    let mut tape = Tape::default();
    for offset in [
        r#""1000""#,
        "300",
        "-3",
        "3.02e1",
        "true",
        "null",
        "01",
        "1.",
        r#""9223372036854775807""#,
    ] {
        for msg in [
            r#"{"runs":[null,{"text":"wow!!"},{"emoji":{"shortcuts":[":a:"]}}]}"#,
            r#"{"simpleText":"a\uD83D\uDE00b"}"#,
            r#"{"runs":[],"simpleText":" fallback "}"#,
            r#"{"simpleText":"ignored","simpleText":"ᄏ 🎬!!"}"#,
            r#"{"simpleText":"bad\uD800"}"#,
        ] {
            let line = format!(
                r#"{{"videoOffsetTimeMsec":"0","videoOffsetTimeMsec":{offset},"addChatItemAction":{{"item":{{"liveChatTextMessageRenderer":{{"message":{msg}}}}}}}}}"#
            );
            assert_eq!(
                format!("{:?}", parse::chat(&line, 7, &mut tape)),
                format!("{:?}", canonical(&line)),
                "{line}"
            );
        }
    }
    for unknown in [
        "[".repeat(49) + &"]".repeat(49),
        format!("[{}null]", "null,".repeat(32768)),
        format!("[{}0]", "0,".repeat(300)),
    ] {
        let line = format!("{{\"unknown\":{unknown}}}");
        assert_eq!(
            format!("{:?}", parse::chat(&line, 7, &mut tape)),
            format!("{:?}", canonical(&line))
        );
    }
}

#[test]
fn excerpt_has_original_utf16_and_whitespace_boundaries() {
    for n in [0, 97, 98, 99, 100, 101] {
        for suffix in ["🎬", "  🎬  z", "    x", "", "\u{2003} "] {
            let text = "a".repeat(n) + suffix;
            if text.trim().is_empty() {
                continue;
            }
            let line = format!(
                r#"{{"videoOffsetTimeMsec":0,"addChatItemAction":{{"item":{{"liveChatTextMessageRenderer":{{"message":{{"simpleText":{}}}}}}}}}}}"#,
                json::quote(&text)
            );
            let r = parse::chat(&line, 0, &mut Tape::default())
                .unwrap()
                .unwrap();
            assert_eq!(
                r.text,
                parse::excerpt(&text.split_whitespace().collect::<Vec<_>>().join(" "), 100)
            );
        }
    }
}

#[test]
fn ordered_spills_and_single_late_inversion_are_replayable() {
    for inversion in [false, true] {
        let mut scratch = Scratch::new().unwrap();
        let mut sorter = Sorter::default();
        let mut expected = Vec::new();
        for n in 0..(RUN * 3 + 1) {
            let key = (
                if inversion && n == RUN * 3 {
                    0
                } else {
                    n as i64 / 3
                },
                n as u64,
            );
            expected.push(key);
            sorter
                .push(
                    Record {
                        key,
                        ..Record::default()
                    },
                    &mut scratch,
                )
                .unwrap();
        }
        let rows = sorter.finish(&mut scratch, &Cancel::new(false)).unwrap();
        expected.sort_unstable();
        for _ in 0..2 {
            assert_eq!(
                rows.iter()
                    .unwrap()
                    .map(|r| r.unwrap().key)
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }
}
