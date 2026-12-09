//! Small, resource-bounded JSON reader for protocol v1 and NDJSON records.
//! Keep number lexemes exact; object order matters for yt-dlp renderer selection.
use crate::{Error, Result};
use std::fmt::Write as _;

#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(String),
    Str(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}
impl Json {
    pub fn get(&self, key: &str) -> Option<&Self> {
        self.fields()?
            .iter()
            .rev()
            .find(|p| p.0 == key)
            .map(|p| &p.1)
    }
    pub fn fields(&self) -> Option<&[(String, Json)]> {
        if let Self::Object(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn array(&self) -> Option<&[Json]> {
        if let Self::Array(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn string(&self) -> Option<&str> {
        if let Self::Str(s) = self {
            Some(s)
        } else {
            None
        }
    }
    pub fn text(&self, k: &str) -> Result<&str> {
        self.get(k)
            .and_then(Self::string)
            .ok_or(Error::Invalid("expected string field"))
    }
    pub fn unsigned(&self) -> Result<u64> {
        if let Self::Num(s) = self {
            if let Ok(n) = s.parse::<u64>() {
                return Ok(n);
            }
        }
        Err(Error::Invalid("expected nonnegative integer"))
    }
    pub fn size(&self, k: &str) -> Result<usize> {
        self.get(k)
            .ok_or(Error::Invalid("missing size"))?
            .unsigned()?
            .try_into()
            .map_err(|_| Error::Invalid("size overflow"))
    }
    pub fn flag(&self, k: &str) -> Result<bool> {
        match self.get(k) {
            Some(Self::Bool(b)) => Ok(*b),
            None => Ok(false),
            _ => Err(Error::Invalid("expected boolean field")),
        }
    }
}

pub fn quote(s: &str) -> String {
    let mut out = String::from('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{0}'..='\u{1f}' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

const BAD: Error = Error::Invalid("malformed JSON");
struct Parser<'a> {
    src: &'a str,
    i: usize,
    nodes: u32,
}
impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.src.as_bytes().get(self.i).copied()
    }
    fn eat(&mut self, b: u8) -> bool {
        if self.peek() != Some(b) {
            return false;
        }
        self.i += 1;
        true
    }
    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.i += 1;
        }
    }
    fn hex(&mut self) -> Result<u32> {
        let bytes = self.src.as_bytes().get(self.i..self.i + 4).ok_or(BAD)?;
        let mut n = 0;
        for b in bytes {
            n = n * 16 + (*b as char).to_digit(16).ok_or(BAD)?;
        }
        self.i += 4;
        Ok(n)
    }
    fn string(&mut self) -> Result<String> {
        if !self.eat(b'"') {
            return Err(BAD);
        }
        let mut plain = self.i;
        let mut out = String::new();
        loop {
            let c = self.peek().ok_or(BAD)?;
            if c < 32 {
                return Err(BAD);
            }
            if c != b'"' && c != b'\\' {
                self.i += 1;
                continue;
            }
            out.push_str(&self.src[plain..self.i]);
            self.i += 1;
            if c == b'"' {
                return Ok(out);
            }
            let escape = self.peek().ok_or(BAD)?;
            self.i += 1;
            out.push(match escape {
                b'"' | b'\\' | b'/' => escape as char,
                b'b' => '\x08',
                b'f' => '\x0c',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'u' => {
                    let mut n = self.hex()?;
                    if (0xd800..=0xdbff).contains(&n) {
                        if !self.eat(b'\\') || !self.eat(b'u') {
                            return Err(BAD);
                        }
                        let low = self.hex()?;
                        if !(0xdc00..=0xdfff).contains(&low) {
                            return Err(BAD);
                        }
                        n = 0x10000 + ((n - 0xd800) << 10) + low - 0xdc00;
                    }
                    char::from_u32(n).ok_or(BAD)?
                }
                _ => return Err(BAD),
            });
            plain = self.i;
        }
    }
    fn digits(&mut self) -> Result<()> {
        let start = self.i;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.i += 1;
        }
        if start == self.i { Err(BAD) } else { Ok(()) }
    }
    fn number(&mut self) -> Result<Json> {
        let start = self.i;
        self.eat(b'-');
        if !self.eat(b'0') {
            self.digits()?;
        }
        if self.eat(b'.') {
            self.digits()?;
        }
        if self.eat(b'E') || self.eat(b'e') {
            if !self.eat(b'-') {
                self.eat(b'+');
            }
            self.digits()?;
        }
        Ok(Json::Num(self.src[start..self.i].into()))
    }
    fn value(&mut self, depth: u8) -> Result<Json> {
        self.nodes += 1;
        if depth > 48 || self.nodes > 32_768 {
            return Err(Error::Limit("JSON complexity"));
        }
        self.space();
        match self.peek() {
            Some(b'{') => {
                self.i += 1;
                self.space();
                let mut v = Vec::new();
                if !self.eat(b'}') {
                    loop {
                        self.space();
                        let key = self.string()?;
                        self.space();
                        if !self.eat(b':') {
                            return Err(BAD);
                        }
                        v.push((key, self.value(depth + 1)?));
                        self.space();
                        if self.eat(b'}') {
                            break;
                        }
                        if !self.eat(b',') {
                            return Err(BAD);
                        }
                    }
                }
                Ok(Json::Object(v))
            }
            Some(b'[') => {
                self.i += 1;
                self.space();
                let mut v = Vec::new();
                if !self.eat(b']') {
                    loop {
                        v.push(self.value(depth + 1)?);
                        self.space();
                        if self.eat(b']') {
                            break;
                        }
                        if !self.eat(b',') {
                            return Err(BAD);
                        }
                    }
                }
                Ok(Json::Array(v))
            }
            Some(b'"') => Ok(Json::Str(self.string()?)),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => {
                for (word, v) in [
                    ("null", Json::Null),
                    ("false", Json::Bool(false)),
                    ("true", Json::Bool(true)),
                ] {
                    if self.src[self.i..].starts_with(word) {
                        self.i += word.len();
                        return Ok(v);
                    }
                }
                Err(BAD)
            }
        }
    }
}
pub fn parse(bytes: &[u8]) -> Result<Json> {
    let src = std::str::from_utf8(bytes).map_err(|_| BAD)?;
    let mut p = Parser {
        src,
        i: 0,
        nodes: 0,
    };
    let value = p.value(0)?;
    p.space();
    if p.i == src.len() {
        Ok(value)
    } else {
        Err(BAD)
    }
}
