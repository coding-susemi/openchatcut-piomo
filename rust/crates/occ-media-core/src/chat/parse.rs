use super::runs::Record;
use crate::json::{self, Json};
use crate::{Error, Result};
use occ_time::TICKS_PER_SECOND;

const PER_MS: i64 = TICKS_PER_SECOND / 1000;
pub fn excerpt(text: &str, units: usize) -> String {
    let mut left = units;
    text.chars()
        .take_while(|c| {
            if c.len_utf16() > left {
                return false;
            }
            left -= c.len_utf16();
            true
        })
        .collect()
}
fn chat_reaction(s: &str) -> bool {
    if [
        "ㅋㅋ",
        "ㅎㅎ",
        "ㄷㄷ",
        "레전드",
        "미쳤",
        "대박",
        "헐",
        "ㄹㅇ",
        "개웃",
        "미친",
        "!!",
    ]
    .iter()
    .any(|k| s.contains(k))
        || s.split_whitespace().any(|w| w == "와")
    {
        return true;
    }
    // A shortcut needs both colons and 1..24 word/Hangul characters between them.
    let mut length = None;
    for c in s.chars() {
        if c == ':' {
            if matches!(length, Some(1..=24)) {
                return true;
            }
            length = Some(0);
        } else if c.is_ascii_alphanumeric() || c == '_' || ('가'..='힣').contains(&c) {
            length = length.map(|n| n + 1);
        } else {
            length = None;
        }
    }
    false
}
fn add_item(v: &Json) -> Option<&Json> {
    v.get("addChatItemAction")?.get("item")
}
fn message(v: &Json) -> String {
    let msg = v.get("message");
    if let Some(runs) = msg
        .and_then(|o| o.get("runs"))
        .and_then(Json::array)
        .filter(|a| !a.is_empty())
    {
        return runs
            .iter()
            .filter_map(|r| {
                r.get("text")
                    .and_then(Json::string)
                    .or_else(|| r.get("emoji")?.get("shortcuts")?.array()?.first()?.string())
            })
            .collect::<String>();
    }
    msg.and_then(|m| m.get("simpleText"))
        .and_then(Json::string)
        .or_else(|| v.get("purchaseAmountText")?.get("simpleText")?.string())
        .unwrap_or("")
        .to_owned()
}
pub fn chat(line: &str, ordinal: u64) -> Result<Option<Record>> {
    if !line.starts_with('{') {
        return Ok(None);
    }
    let entry = match json::parse(line.as_bytes()) {
        Ok(e) => e,
        Err(Error::Invalid(_)) => return Ok(None),
        Err(e) => return Err(e),
    };
    let replay = entry.get("replayChatItemAction");
    let offset = replay
        .and_then(|r| r.get("videoOffsetTimeMsec"))
        .or_else(|| entry.get("videoOffsetTimeMsec"));
    let Some(Json::Num(s) | Json::Str(s)) = offset else {
        return Ok(None);
    };
    let Ok(ms) = s.parse::<i64>() else {
        return Ok(None);
    };
    if ms < 0 {
        return Ok(None);
    }
    let tick = ms
        .checked_mul(PER_MS)
        .ok_or(Error::Limit("timestamp range"))?;
    let item = replay
        .and_then(|r| r.get("actions"))
        .and_then(Json::array)
        .and_then(|a| a.iter().find_map(add_item))
        .or_else(|| add_item(&entry));
    let Some((key, v)) = item.and_then(Json::fields).and_then(|a| {
        a.iter()
            .find(|(k, _)| k.starts_with("liveChat") && k.ends_with("Renderer"))
    }) else {
        return Ok(None);
    };
    let paid = matches!(
        &**key,
        "liveChatPaidMessageRenderer" | "liveChatPaidStickerRenderer"
    );
    let raw = message(v);
    let mut text = raw.trim();
    if text.is_empty() {
        if !paid {
            return Ok(None);
        }
        text = "superchat";
    }
    let react = paid || chat_reaction(text);
    let rank = text.encode_utf16().count() as u32;
    let text = excerpt(&text.split_whitespace().collect::<Vec<_>>().join(" "), 100);
    Ok(Some(Record {
        key: (tick, ordinal),
        weight: 1 + 2 * react as u32 + 3 * paid as u32,
        rank,
        flags: 2 * paid as u8 + react as u8,
        text,
    }))
}
fn cue_time(s: &str) -> Option<i64> {
    let s = s.split_whitespace().next()?;
    let (hms, frac) = s.split_once(['.', ','])?;
    if !(1..=3).contains(&frac.len()) || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut parts = hms.rsplit(':');
    let sec = parts.next()?;
    let min = parts.next()?;
    let hr = parts.next().unwrap_or("0");
    if parts.next().is_some()
        || sec.len() != 2
        || !(1..=2).contains(&min.len())
        || ![sec, min, hr]
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let seconds = hr
        .parse::<i64>()
        .ok()?
        .checked_mul(3600)?
        .checked_add(min.parse::<i64>().ok()? * 60 + sec.parse::<i64>().ok()?)?;
    seconds
        .checked_mul(1000)?
        .checked_add(frac.parse::<i64>().ok()? * 10i64.pow(3 - frac.len() as u32))?
        .checked_mul(PER_MS)
}
fn plain(s: &str) -> String {
    // Skip VTT markup without treating a literal unmatched '<' as the rest of a tag.
    let mut out = String::new();
    let mut rest = s;
    while let Some((before, after)) = rest.split_once('<') {
        out.push_str(before);
        if let Some((tag, tail)) = after.split_once('>') {
            if !tag.is_empty() {
                out.push(' ');
                rest = tail;
                continue;
            }
        } else {
            out.push('<');
            out.push_str(after);
            rest = "";
            break;
        }
        out.push('<');
        rest = after;
    }
    out.push_str(rest);
    for e in ["&nbsp;", "&amp;", "&lt;", "&gt;", "&quot;", "&#39;"] {
        out = out.replace(e, " ");
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}
pub fn cue(block: &str, ordinal: u64) -> Option<(Record, i64)> {
    let mut lines = block.lines().map(str::trim);
    let timing = lines.find(|l| l.contains("-->"))?;
    let (start, end) = timing.split_once("-->")?;
    let start = cue_time(start)?;
    let end = cue_time(end).unwrap_or(start).max(start);
    let text = plain(&lines.collect::<Vec<_>>().join(" "));
    if text.is_empty() {
        return None;
    }
    let react = [
        "헐",
        "어?",
        "와",
        "미쳤",
        "대박",
        "레전드",
        "웃",
        "죽",
        "클리어",
        "성공",
        "실패",
        "?",
        "!",
    ]
    .iter()
    .any(|k| text.contains(k));
    let punct = text.bytes().filter(|b| matches!(b, b'?' | b'!')).count() as u32;
    Some((
        Record {
            key: (start, ordinal),
            weight: 1 + 2 * react as u32 + punct,
            rank: 0,
            flags: react as u8,
            text: if react {
                excerpt(&text, 160)
            } else {
                String::new()
            },
        },
        end,
    ))
}
