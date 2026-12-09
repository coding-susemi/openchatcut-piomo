import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { editorCredentialAuthorized } from '../editor-auth.ts';
import { serveDiskFile } from '../media-dir.ts';
import { renderSegment, validateSpec, type SegmentSpec } from './renderer.ts';
import type { SegmentPreviewStore } from './store.ts';

const MAX_INPUT = 128 * 1024 * 1024;
export async function serveSegment(req: IncomingMessage, res: ServerResponse, store: SegmentPreviewStore) {
  const post = req.method === 'POST';
  if (!post && req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  if (!editorCredentialAuthorized(req, post)) { res.writeHead(403).end(); return; }
  const url = new URL(req.url ?? '/', 'http://localhost');
  let spec: SegmentSpec;
  try {
    spec = JSON.parse(url.searchParams.get('spec') ?? '');
    await validateSpec(spec);
  } catch { res.writeHead(400).end(); return; }
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!post) {
      if (!await store.read(spec, controller.signal, file => serveDiskFile(req, res, file))) res.writeHead(404).end();
      return;
    }
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1 || length > MAX_INPUT) { res.writeHead(413).end(); return; }
    const skip = Number(url.searchParams.get('skip') ?? 0);
    await mkdir(store.dir, { recursive: true });
    const input = join(store.dir, `${randomUUID()}.input.part`);
    try {
      await pipeline(req, createWriteStream(input, { flags: 'wx' }), { signal: controller.signal });
      await store.ensure(spec, controller.signal, (part, signal) => renderSegment(spec, input, part, signal, skip));
    } finally { await rm(input, { force: true }); }
    res.writeHead(204).end();
  } finally { res.removeListener('close', abort); }
}
