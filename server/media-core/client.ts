import { stat } from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnMediaProcess } from '../media-process.ts';
import { encodeFrame, FrameDecoder, MAX_FRAME, type Frame, type Header } from './framing.ts';
import { createCoreSession, killCoreTree } from './session.ts';

export async function mediaCoreBinary() {
  const override = process.env.OPENCHATCUT_MEDIA_CORE?.trim();
  const name = process.platform === 'win32' ? 'occ-media-core.exe' : 'occ-media-core';
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = override ? [resolve(override)] : [
    // In an installed app never execute a binary relative to the launcher's cwd.
    fileURLToPath(new URL(`../../rust/target/release/${name}`, import.meta.url)),
    ...(resources ? [join(resources, 'occ-media-core', `${process.platform}-${process.arch}`, name)] : []),
  ];
  for (const file of candidates) if ((await stat(file).catch(() => null))?.isFile()) return file;
  return null;
}

export class CoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

// v1 has one worker and no queue. Give concurrent requests isolated sessions:
// cancelling one can never kill another, and every launch negotiates its version.
export async function requestCore(op: string, fields: Header = {}, options: {
  signal?: AbortSignal; payload?: Buffer; executable?: string; args?: string[];
} = {}): Promise<Frame> {
  const { signal } = options;
  signal?.throwIfAborted();
  const executable = options.executable ?? await mediaCoreBinary();
  if (!executable) throw new CoreError('unavailable', 'media-core binary missing');
  const session = createCoreSession();
  try {
    signal?.throwIfAborted();
    const child = spawnMediaProcess(executable, options.args ?? [], {
      detached: process.platform !== 'win32',
      env: { ...process.env, TMP: session.dir, TEMP: session.dir, TMPDIR: session.dir, OCC_CORE_SESSION: session.dir },
    });
    session.attach(child);
    const decoder = new FrameDecoder();
    const closed = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>(resolve =>
      child.once('close', (code, sig) => resolve({ code, sig })));
    let failure: Error | undefined;
    let ready = false;
    let reply: Frame | undefined;
    let terminating = false;
    const terminate = () => { if (!terminating) { terminating = true; killCoreTree(child); } };
    const fail = (e: Error) => { failure ??= e; terminate(); };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.pipe(process.stderr, { end: false });
    const send = (header: Header, payload?: Buffer) => child.stdin.write(encodeFrame(header, payload));
    const accept = (frame: Frame) => {
      const h = frame.header;
      if (!ready) {
        if (h.reqId !== 0 || h.type !== 'handshake' || h.version !== 1 || h.maxFrameBytes !== MAX_FRAME
            || !Array.isArray(h.ops) || !h.ops.includes(op) || frame.payload.length) throw new CoreError('incompatible_handshake', 'incompatible media-core handshake');
        ready = true;
        clearTimeout(handshakeTimeout);
        send({ ...fields, op, reqId: 1 }, options.payload);
        channel('openchatcut.media-core.dispatched').publish({ op, pid: child.pid });
      } else {
        if (h.reqId !== 1 || reply) throw Error('unexpected media-core response');
        if (h.type === 'cancel_ack' && signal?.aborted) return;
        if (signal?.aborted) { terminate(); return; }
        if (h.type === 'error') {
          failure = new CoreError(String(h.code), String(h.message));
          child.stdin.end();
          return;
        }
        if (h.type !== 'result' || !['ok','no_signals'].includes(String(h.status))) throw Error('bad media-core result');
        reply = frame;
        child.stdin.end();
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      try { decoder.push(chunk, accept); } catch (e) {
        fail(e instanceof CoreError ? e : new CoreError('invalid_frame', (e as Error).message));
      }
    });
    let grace: NodeJS.Timeout | undefined;
    const abort = () => {
      if (ready && !child.stdin.writableEnded) {
        send({ op: 'cancel', reqId: 1 });
        grace = setTimeout(terminate, 250);
      } else terminate();
    };
    const timeout = setTimeout(() => fail(Error('media-core timed out')), 120_000);
    const handshakeTimeout = setTimeout(() => fail(Error('media-core handshake timed out')), 3000);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      send({ op: 'handshake', reqId: 0, version: 1 });
      const { code, sig } = await closed;
      signal?.throwIfAborted();
      if (failure) throw failure;
      if (code !== 0 || sig) throw new CoreError('worker_exit', `media-core exited (${sig ?? code})`);
      if (!reply || !decoder.complete) throw new CoreError('invalid_frame', 'incomplete media-core response');
      return reply;
    } finally {
      clearTimeout(timeout);
      clearTimeout(handshakeTimeout);
      clearTimeout(grace);
      signal?.removeEventListener('abort', abort);
    }
  } finally {
    await session.dispose();
  }
}
