//! A scratch tape of borrowed token ranges for ordinary NDJSON. A short tape
//! or unsupported lexeme (e.g. an escaped JSON string) defers the *whole*
//! line to the protocol JSON parser. Never return a partially validated row.
use crate::json::Json;

pub trait View<'a>: Copy {
    fn fields(self) -> impl Iterator<Item = (&'a str, Self)>;
    fn items(self) -> impl Iterator<Item = Self>;
    fn string(self) -> Option<&'a str>;
    fn number(self) -> Option<&'a str>;
    fn get(self, key: &str) -> Option<Self> {
        self.fields()
            .filter(|(k, _)| *k == key)
            .last()
            .map(|(_, v)| v)
    }
}
impl<'a> View<'a> for &'a Json {
    fn fields(self) -> impl Iterator<Item = (&'a str, Self)> {
        Json::fields(self)
            .unwrap_or_default()
            .iter()
            .map(|(k, v)| (k.as_str(), v))
    }
    fn items(self) -> impl Iterator<Item = Self> {
        self.array().unwrap_or_default().iter()
    }
    fn string(self) -> Option<&'a str> {
        Json::string(self)
    }
    fn number(self) -> Option<&'a str> {
        if let Json::Num(s) = self {
            Some(s)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Slot {
    start: u32,
    end: u32,
    next: u16,
}
#[derive(Default)]
pub struct Tape {
    slots: Vec<Slot>,
}
#[derive(Clone, Copy)]
pub struct Token<'a> {
    src: &'a str,
    slots: &'a [Slot],
    i: usize,
}
impl<'a> Token<'a> {
    fn at(self, i: usize) -> Self {
        Self { i, ..self }
    }
    fn raw(self) -> &'a str {
        let s = self.slots[self.i];
        &self.src[s.start as usize..s.end as usize]
    }
}
impl<'a> View<'a> for Token<'a> {
    fn fields(self) -> impl Iterator<Item = (&'a str, Self)> {
        let start = self.i + 1;
        let end = if self.raw().starts_with('{') {
            self.slots[self.i].next as usize
        } else {
            start
        };
        Fields {
            token: self,
            start,
            end,
        }
    }
    fn items(self) -> impl Iterator<Item = Self> {
        let mut i = self.i + 1;
        let end = if self.raw().starts_with('[') {
            self.slots[self.i].next as usize
        } else {
            i
        };
        std::iter::from_fn(move || {
            if i >= end {
                return None;
            }
            let v = self.at(i);
            i = self.slots[i].next as usize;
            Some(v)
        })
    }
    fn string(self) -> Option<&'a str> {
        self.raw().strip_prefix('"')?.strip_suffix('"')
    }
    fn number(self) -> Option<&'a str> {
        let raw = self.raw();
        matches!(raw.as_bytes()[0], b'-' | b'0'..=b'9').then_some(raw)
    }
}
struct Fields<'a> {
    token: Token<'a>,
    start: usize,
    end: usize,
}
impl<'a> Iterator for Fields<'a> {
    type Item = (&'a str, Token<'a>);
    fn next(&mut self) -> Option<Self::Item> {
        if self.start >= self.end {
            return None;
        }
        let key = self.token.at(self.start);
        let v = self.token.at(self.start + 1);
        self.start = v.slots[v.i].next as usize;
        Some((key.string()?, v))
    }
}

impl Tape {
    pub fn parse<'a>(&'a mut self, src: &'a str) -> Option<Token<'a>> {
        self.slots.clear();
        let mut p = Parser {
            bytes: src.as_bytes(),
            slots: &mut self.slots,
            pos: 0,
        };
        p.value(0)?;
        p.space();
        (p.pos == src.len()).then_some(Token {
            src,
            slots: &self.slots,
            i: 0,
        })
    }
}
struct Parser<'a> {
    bytes: &'a [u8],
    slots: &'a mut Vec<Slot>,
    pos: usize,
}
impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }
    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
            self.pos += 1;
        }
    }
    fn eat(&mut self, b: u8) -> bool {
        if self.peek() != Some(b) {
            return false;
        }
        self.pos += 1;
        true
    }
    fn string(&mut self) -> Option<()> {
        if !self.eat(b'"') {
            return None;
        }
        let end = self.bytes[self.pos..]
            .iter()
            .position(|&b| b == b'"' || b == b'\\' || b < 32)?;
        self.pos += end;
        self.eat(b'"').then_some(())
    }
    fn reserve(&mut self) -> Option<usize> {
        let i = self.slots.len();
        if i >= 256 {
            return None;
        }
        self.slots.push(Slot {
            start: self.pos as u32,
            ..Slot::default()
        });
        Some(i)
    }
    fn close(&mut self, i: usize) {
        let n = self.slots.len();
        self.slots[i].end = self.pos as u32;
        self.slots[i].next = n as u16;
    }
    fn value(&mut self, depth: u8) -> Option<()> {
        if depth > 48 {
            return None;
        }
        self.space();
        let i = self.reserve()?;
        match self.peek()? {
            b'{' | b'[' => {
                let object = self.eat(b'{');
                if !object {
                    self.pos += 1;
                }
                let close = if object { b'}' } else { b']' };
                self.space();
                if !self.eat(close) {
                    loop {
                        if object {
                            self.space();
                            let k = self.reserve()?;
                            self.string()?;
                            self.close(k);
                            self.space();
                            if !self.eat(b':') {
                                return None;
                            }
                        }
                        self.value(depth + 1)?;
                        self.space();
                        if self.eat(close) {
                            break;
                        }
                        if !self.eat(b',') {
                            return None;
                        }
                    }
                }
            }
            b'"' => self.string()?,
            b'-' | b'0'..=b'9' => {
                self.eat(b'-');
                if !self.eat(b'0') {
                    let start = self.pos;
                    while self.peek().is_some_and(|b| b.is_ascii_digit()) {
                        self.pos += 1;
                    }
                    if start == self.pos {
                        return None;
                    }
                }
            }
            _ => {
                let n = [b"true".as_slice(), b"false", b"null"]
                    .into_iter()
                    .find(|w| self.bytes[self.pos..].starts_with(w))?
                    .len();
                self.pos += n;
            }
        }
        self.close(i);
        Some(())
    }
}
