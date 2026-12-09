#![forbid(unsafe_code)]
mod chat;
mod directory;
mod gop;
mod ipc;
#[cfg(test)]
mod ipc_test;
mod json;
mod pcm;
mod rgba;

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug)]
pub enum Error {
    Invalid(&'static str),
    Limit(&'static str),
    Unsupported(&'static str),
    Io(io::Error),
    Cancelled,
}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}
impl Error {
    fn code(&self) -> &'static str {
        match self {
            Self::Invalid(_) => "invalid_input",
            Self::Limit(_) => "limit_reached",
            Self::Unsupported(_) => "unsupported",
            Self::Io(_) => "io_error",
            Self::Cancelled => "cancelled",
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(m) | Self::Limit(m) | Self::Unsupported(m) => f.write_str(m),
            Self::Io(e) => e.fmt(f),
            Self::Cancelled => f.write_str("request cancelled"),
        }
    }
}
type Result<T> = std::result::Result<T, Error>;
type Cancel = AtomicBool;
fn check(cancel: &Cancel) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}
struct Reply {
    status: &'static str,
    fields: String, // trusted, encoded extra JSON members including comma
    payload: Vec<u8>,
}
impl Reply {
    fn ok(fields: String, payload: Vec<u8>) -> Self {
        Self {
            status: "ok",
            fields,
            payload,
        }
    }
}
fn main() -> std::process::ExitCode {
    match ipc::serve(io::stdin().lock(), io::stdout()) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("occ-media-core: {e}");
            std::process::ExitCode::FAILURE
        }
    }
}
