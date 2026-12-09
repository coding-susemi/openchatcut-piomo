# occ-media-core protocol v1

Server-owned, single-worker helper. No codecs, network, or external Rust packages.
The server owns file discovery/access policy and FFmpeg processes. Paths passed
to this binary must name regular local files/directories selected by the server.

## Transport

Both streams use `u32le headerLen | u32le payloadLen | UTF-8 JSON object | payload`.
`maxFrameBytes = 67108864` **including** the 8-byte prefix; header limit 256 KiB.
There is no newline or padding. Stdout is frames only; diagnostics go to stderr.
Oversized/malformed framing, missing request identity, or EOF inside a frame is
fatal. Clean EOF drains the current request. Ordinary operation errors are framed:
`{"reqId":...,"type":"error","code":"invalid_input|unsupported|limit_reached|io_error|cancelled","message":"..."}`.
Do not interpret a resource limit or I/O error as an empty result.

- Start with `{"op":"handshake","version":1,"reqId":"hello"}`. Reply type
  `handshake` advertises `version`, `maxFrameBytes`, `ops`.
- Send `{"op":...,"reqId":..., ...}`. IDs are nonempty strings (≤128 UTF-8
  bytes) or nonnegative JSON safe integers. Wait for the terminal `result` or
  `error` before submitting another job; there is no work queue.
- `{"op":"cancel","reqId":ID}` targets that job, not a new request. A
  `cancel_ack` with `active:true` guarantees a subsequent `error/cancelled` for
  that ID. `active:false` means nothing remains to cancel. Cancellation is
  cooperative. The reader still handles frames while the worker processes a job.
- Success: `{"type":"result","reqId":ID,"status":"ok",...}`. Only `rgba` and
  `pcmPeaks` accept binary request payloads.

## Operations

**scoreHighlights** — `chatPath?:string`, `captionPaths?:string[]` (VTT/SRT),
`maxBytes?:uint` (aggregate byte budget, lowerable from 512 MiB). Reads sources
directly, never as a frame. Returns `moments` with the JS highlight moment fields
(`atSeconds, score, signal, chatCount, samples, quote`) plus exact decimal `tick`,
`endTick`, `bytesRead`, `eventCount`. If no window qualifies: `result/no_signals`.
Thresholds, 15s/10s forward windows, sample ranking, and per-signal suppression
follow `yt-dlp-highlight-signals.ts`; JS still owns heatmap scoring and final
candidate merging. 2M events, 64 caption files, 256 KiB per line/cue. Exceeding
a bound yields `error/limit_reached`, **never** partial or `no_signals`.

Sort order is `(tick,inputOrdinal)`; disk runs hold 2,048 records each, merged
with fan-in 8. Two independent cursors perform the sliding sum, even for a
window containing every event. Window scores also use bounded runs. A third
pass collects only the selected samples. Regular completion, errors, and
cooperative cancellation remove private scratch under the OS temp directory.
Use a server-owned per-process temp directory if killed helpers must be reaped.

**pcmPeaks** — `samplesPerBin:positive u32`, payload = mono 8 kHz signed
16-bit little-endian PCM. Alternatively pass `path` and no payload to stream
arbitrarily long PCM files. Final partial bins are included; a dangling byte
is invalid. Result `count, samplesPerBin, sampleRate, peaksPerSecond` and
`count` little-endian u16 peak thousandths; divide by 1000 to get JS peaks.
Limit 120,000 bins; choose `samplesPerBin` from duration as in the JS adapter.

**directoryIndex** — `path`, optional `mediaOnly` (default false). Payload is
a UTF-8 JSON array of `{path,name}` using native absolute paths. Sorted by UTF-8
path bytes independent of process locale; a UI requiring locale collation can
sort these rows with `localeCompare`. Header `scannedEntries` includes skipped
links; `mediaFiles` counts recognized extensions. Same depth/file/entry limits
as `shared/directory-scan.ts`. Links/junctions, even in the requested root
chain, are not descended. Windows pins ancestry against writes/deletes. Unix
uses directory descriptor paths (`/proc/self/fd`, otherwise `/dev/fd`);
unavailable descriptor traversal fails rather than reverting to an unsafe walk.

**gopIndex** — `path` to a classic MP4. Returns the first video track's samples
in movie presentation order, **not DTS**. Per 12-byte payload row: signed i64le
presentation tick, then u32le `(sync << 31) | oneBasedSampleNumber`.
`ticksPerSecond` is a decimal string, `count` is the row count. Caller applies
container `origin` when translating to its viewport. Supports extended atoms,
VFR `stts`, signed/unsigned `ctts`, `stss` (absent = all sync), unit-rate trim
and optional leading empty edit. Fragmented/complex-edited media requests JS
fallback via an error; never invents timestamps from average FPS. Limits:
32 MiB `moov`, 1M video samples; `mdat` is skipped.

**rgba** — `width,height` and straight, sRGB-encoded RGBA8. `mode:"resize"`
takes one image and `outWidth,outHeight` and uses pixel-center bilinear sampling
with clamped edges. `mode:"over"|"crossDissolve"|"dissolve"` takes two same-size
images concatenated **backdrop first**, plus optional `opacity` in `[0,1]`.
`over` composites source-over, `crossDissolve` interpolates, `dissolve` uses a
deterministic per-pixel stochastic threshold. All operate on premultiplied
linear f32, then unpremultiply and encode to straight RGBA8. ≤8192 per axis and
≤4096×2160 pixels per image; the combined transport bound still applies.
