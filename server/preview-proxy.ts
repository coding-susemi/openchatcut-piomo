import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { sha256File } from '../shared/node-content-hash.ts';
import { stat } from 'node:fs/promises';
import { resolveUploadReference } from './media-dir.ts';
import { buildChunk, cachedChunk, epochOf, pinChunk } from './vod-proxy/chunkStore.ts';
import { playlistWindows, probeVodSource } from './vod-proxy/gopIndex.ts';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { ffmpegBin, ffprobeBin } from './media-binaries.ts';
import { ffmpegThreadArgs, spawnMediaProcess } from './media-process.ts';

const PROBE_TIMEOUT_MS = 60_000;
const PROXY_TIMEOUT_MS = 30 * 60_000;
export const GOP_SAMPLE_SECONDS = 12;
const LONG_GOP_SECONDS = 4;
const MAX_CAPTURE_CHARS = 1024 * 1024;
const DIRECT_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);

export interface PreviewSourceProbe {
  durationMs: number;
  width: number;
  height: number;
  codec: string;
  longGop: boolean;
  unstableCodec: boolean;
}

export interface PreviewProcessOutput { stdout: string; stderr: string }

function abortError(): Error {
  const error = new Error('derivative request cancelled');
  error.name = 'AbortError';
  return error;
}

function appendBounded(value: string, chunk: Buffer): string {
  const next = value + String(chunk);
  return next.length <= MAX_CAPTURE_CHARS ? next : next.slice(-MAX_CAPTURE_CHARS / 2);
}

export function runPreviewProcess(
  command: string,
  args: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewProcessOutput> {
  return new Promise((resolve, reject) => {
    const child = spawnMediaProcess(command, [...ffmpegThreadArgs(), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const abort = () => child.kill('SIGKILL');
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); });
    child.on('error', (error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(abortError());
      else if (timedOut) reject(new Error(`${command} timed out`));
      else if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exit ${code}: ${stderr.slice(-500)}`));
    });
  });
}

/** True when a keyframe gap inside the sampled window exceeds LONG_GOP_SECONDS.
 * `sampleSeconds` defaults to the preview probe's leading window; pass
 * Infinity when `frames` covers the whole file. */
export function parseLongGop(
  frames: ReadonlyArray<{ best_effort_timestamp_time?: string }> | undefined,
  durationMs: number,
  sampleSeconds: number = GOP_SAMPLE_SECONDS,
): boolean {
  if (durationMs <= LONG_GOP_SECONDS * 2000) return false;
  const sampleEnd = Math.min(sampleSeconds, durationMs / 1000);
  const times = (frames ?? [])
    .map((frame) => Number(frame.best_effort_timestamp_time))
    .filter((time) => Number.isFinite(time) && time >= 0 && time <= sampleEnd)
    .sort((a, b) => a - b);
  if (!times.length) return true;
  let previous = 0;
  let largestGap = times[0];
  for (const time of times) {
    largestGap = Math.max(largestGap, time - previous);
    previous = time;
  }
  return Math.max(largestGap, sampleEnd - previous) > LONG_GOP_SECONDS;
}

export async function probePreviewSource(file: string, signal: AbortSignal): Promise<PreviewSourceProbe> {
  const { stdout } = await runPreviewProcess(ffprobeBin(), [
    '-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
    '-read_intervals', `%+${GOP_SAMPLE_SECONDS}`, '-show_frames', '-show_streams', '-show_format',
    '-show_entries', 'format=duration:stream=codec_name,width,height:frame=best_effort_timestamp_time',
    '-of', 'json', file,
  ], signal, PROBE_TIMEOUT_MS);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_name?: string; width?: number; height?: number }>;
    frames?: Array<{ best_effort_timestamp_time?: string }>;
  };
  const stream = parsed.streams?.[0];
  const durationMs = Math.max(0, Math.round(Number(parsed.format?.duration ?? 0) * 1000));
  const codec = stream?.codec_name?.toLowerCase() ?? '';
  return {
    durationMs,
    width: stream?.width ?? 0,
    height: stream?.height ?? 0,
    codec,
    longGop: parseLongGop(parsed.frames, durationMs),
    unstableCodec: !DIRECT_CODECS.has(codec),
  };
}

export function previewProxyReason(probe: PreviewSourceProbe, force: boolean): string | null {
  if (force) return 'direct-preview-failed';
  if (probe.width > 1920 || probe.height > 1080) return 'high-resolution';
  if (probe.longGop) return 'long-gop';
  if (probe.unstableCodec) return 'unstable-codec';
  return null;
}

export async function buildPreviewProxy(file: string, output: string, signal: AbortSignal): Promise<void> {
  await runPreviewProcess(ffmpegBin(), [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', file,
    '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
    '-vf', "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-c:v', 'libx264', ...ffmpegThreadArgs(), '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-force_key_frames', 'expr:gte(t,n_forced*0.5)', '-movflags', '+faststart',
    '-c:a', 'aac', '-b:a', '160k', output,
  ], signal, PROXY_TIMEOUT_MS);
}

interface PreviewHit {
  name: string;
  file: string;
  source: { size: number; mtimeMs: number };
}

interface PreviewProxyDependencies {
  resolve: (req: IncomingMessage, res: ServerResponse) => Promise<PreviewHit | null>;
  cachePath: (name: string, source: PreviewHit['source'], kind: string, ext: string) => string;
  atomicBuild: (path: string, build: (tmp: string) => Promise<void>) => Promise<void>;
  runDerivative: <T>(
    req: IncomingMessage,
    res: ServerResponse,
    key: string,
    work: (signal: AbortSignal) => Promise<T>,
    protectedPath?: string,
  ) => Promise<T>;
  serveCached: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  handleError: (res: ServerResponse, label: string, error: unknown) => void;
  logError: (message: string) => void;
}

type ViewportChunk = Awaited<ReturnType<typeof buildChunk>> & { previewSrc: string };
type ProxyPayload = {
  source: Omit<PreviewSourceProbe, 'unstableCodec'> & { src: string };
  proxy:
    | { status: 'not-needed'; reason: string }
    | { status: 'ready'; reason: string; previewSrc: string; thumbnailSrc?: string;
        kind?: 'vod-viewport'; chunk?: ViewportChunk }
    | { status: 'failed'; reason: string; error: string };
};

function sourcePayload(src: string, probe: PreviewSourceProbe): ProxyPayload['source'] {
  return {
    src,
    durationMs: probe.durationMs,
    width: probe.width,
    height: probe.height,
    codec: probe.codec,
    longGop: probe.longGop,
  };
}

async function previousFailure(path: string): Promise<{ reason: string; error: string } | null> {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8')) as { reason: string; error: string };
  } catch {
    return null;
  }
}

async function createProxyPayload(
  hit: PreviewHit,
  src: string,
  force: boolean,
  proxyPath: string,
  statusPath: string,
  deps: PreviewProxyDependencies,
  signal: AbortSignal,
): Promise<ProxyPayload> {
  const probe = await probePreviewSource(hit.file, signal);
  const source = sourcePayload(src, probe);
  if (probe.longGop || isVod(hit,probe)) {
    const epoch = epochOf(hit.source);
    const timeMs = 0; // The initial viewport is centered on the source in-point.
    const path = deps.cachePath(hit.name,hit.source,'vod-'+timeMs,/\.mov$/i.test(hit.name)?'webm':'mp4');
    const chunk = await buildChunk(hit,path,timeMs/1000,signal,deps.atomicBuild);
    const base = '/api/preview-proxy-file?';
    const chunkSrc = base+new URLSearchParams({src,epoch,timeMs:String(timeMs),segment:'1'});
    return { source, proxy: { status:'ready', reason:'vod-viewport', kind:'vod-viewport', chunk:{...chunk,previewSrc:chunkSrc},
      previewSrc:base+new URLSearchParams({src,epoch,playlist:'1'}),
      thumbnailSrc:chunkSrc,
    } };
  }
  const reason = previewProxyReason(probe, force);
  if (!reason) return { source, proxy: { status: 'not-needed', reason: 'source-compatible' } };
  const previewSrc = `/api/preview-proxy-file?src=${encodeURIComponent(src)}`;
  if (existsSync(proxyPath)) return { source, proxy: { status: 'ready', reason, previewSrc } };
  // `force=1` is the explicit "try again" path: it must discard a memoized
  // failure, otherwise one transient build error pins the clip to the master
  // file for the life of the media with no way back.
  const failed = force ? null : await previousFailure(statusPath);
  if (failed) return { source, proxy: { status: 'failed', ...failed } };
  if (force) await unlink(statusPath).catch(() => undefined);
  try {
    await deps.atomicBuild(proxyPath, (tmp) => buildPreviewProxy(hit.file, tmp, signal));
    await unlink(statusPath).catch(() => {});
    return { source, proxy: { status: 'ready', reason, previewSrc } };
  } catch (error) {
    if (signal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    await deps.atomicBuild(statusPath, (tmp) => writeFile(tmp, JSON.stringify({ reason, error: message })));
    deps.logError(`[preview-proxy] ${message}`);
    return { source, proxy: { status: 'failed', reason, error: message } };
  }
}

/** Ingest and the metadata-only endpoint must not normalize away a seek-hostile master
 * before the player can ask for its first viewport. Sample GOPs only if the cheap criteria miss. */
export async function needsVodAtIngest(hit: PreviewHit, probe: Pick<PreviewSourceProbe,'width'|'height'|'durationMs'>, signal: AbortSignal) {
  return isVod(hit,probe) || (probe.durationMs > LONG_GOP_SECONDS*2000 && (await probePreviewSource(hit.file,signal)).longGop);
}
function isVod(hit: PreviewHit, probe: Pick<PreviewSourceProbe,'width'|'height'|'durationMs'>) {
  return /\.mov$/i.test(hit.name) || hit.source.size > 1.5*1024**3 || probe.durationMs >= 3600000 || probe.width>1920 || probe.height>1080;
}
function chunkRequest(url: URL, hit: PreviewHit, deps: PreviewProxyDependencies) {
  const value = url.searchParams.get('timeMs');
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('invalid seek');
  const epoch = epochOf(hit.source);
  if (url.searchParams.has('epoch') && url.searchParams.get('epoch') !== epoch) throw Error('stale VOD source epoch');
  const timeMs = Number(value);
  const path = deps.cachePath(hit.name,hit.source,'vod-'+timeMs,/\.mov$/i.test(hit.name)?'webm':'mp4');
  return {path, timeMs, epoch};
}

export async function handlePreviewProxy(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PreviewProxyDependencies,
): Promise<void> {
  try {
    const hit = await deps.resolve(req, res);
    if (!hit) return;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const src = url.searchParams.get('src') ?? '';
    if (url.searchParams.has('masterProof')) {
      // Managed copies do not retain the original filesystem mtime. Hashes are authoritative across copies.
      const epoch = epochOf(hit.source);
      const wantHash = url.searchParams.has('digest');
      const digest = wantHash ? await deps.runDerivative(req,res,hit.file+'#digest:'+epoch,()=>sha256File(hit.file)) : undefined;
      if (epochOf(await stat(hit.file)) !== epoch) throw Error('master changed during preflight');
      res.setHeader('Cache-Control','no-store');
      deps.sendJson(res,200,{digest,size:hit.source.size,mtime:resolveUploadReference(hit.name)?hit.source.mtimeMs:undefined}); return;
    }
    if (url.searchParams.has('probe')) {
      const epoch = epochOf(hit.source);
      const info = await deps.runDerivative(req,res,hit.file+'#ingest:'+epoch,async signal=>{
        const s = await probeVodSource(hit.file,signal);
        return {...s,epoch,vod:await needsVodAtIngest(hit,{...s,durationMs:s.duration*1000},signal)};
      });
      deps.sendJson(res,200,info); return;
    }
    if (url.searchParams.has('codecOnly')) {
      const probe = await deps.runDerivative(req, res, hit.file+'#codec:'+epochOf(hit.source),
        signal => probeVodSource(hit.file, signal));
      deps.sendJson(res, 200, { codec: probe.codec }); return;
    }
    if (url.searchParams.has('timeMs')) {
      const {path,timeMs,epoch} = chunkRequest(url,hit,deps);
      const chunk = await deps.runDerivative(req,res,path,signal=>buildChunk(hit,path,timeMs/1000,signal,deps.atomicBuild));
      if (!res.destroyed) deps.sendJson(res,200,{...chunk,epoch,kind:'vod-viewport',status:'ready',previewSrc:'/api/preview-proxy-file?'+new URLSearchParams({src,timeMs:String(timeMs),epoch})});
      return;
    }
    const force = url.searchParams.get('force') === '1';
    const proxyPath = deps.cachePath(hit.name, hit.source, 'proxy', 'mp4');
    const statusPath = deps.cachePath(hit.name, hit.source, 'proxy-status', 'json');
    let payload = await deps.runDerivative(req, res, proxyPath, (signal) => (
      createProxyPayload(hit, src, force, proxyPath, statusPath, deps, signal)
    ));
    if (force && payload.proxy.status === 'not-needed') {
      payload = await deps.runDerivative(req, res, `${proxyPath}#force`, (signal) => (
        createProxyPayload(hit, src, true, proxyPath, statusPath, deps, signal)
      ), proxyPath);
    }
    if (!res.destroyed) deps.sendJson(res, 200, payload);
  } catch (error) {
    deps.handleError(res, 'preview-proxy', error);
  }
}

export async function handlePreviewProxyFile(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PreviewProxyDependencies,
): Promise<void> {
  try {
    const hit = await deps.resolve(req, res);
    if (!hit) return;
    const proxyPath = deps.cachePath(hit.name, hit.source, 'proxy', 'mp4');
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.searchParams.has('playlist')) {
      const epoch = epochOf(hit.source);
      if (url.searchParams.get('epoch') !== epoch) throw Error('stale VOD source epoch');
      const source = await deps.runDerivative(req,res,hit.file+'#probe:'+epoch,signal=>probeVodSource(hit.file,signal));
      const windows = playlistWindows(Math.round(source.duration*1000)/1000);
      const lines = ['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:8','#EXT-X-PLAYLIST-TYPE:VOD'];
      const src = url.searchParams.get('src') ?? '';
      for (const [i,w] of windows.entries()) {
        if (i) lines.push('#EXT-X-DISCONTINUITY');
        lines.push('#EXTINF:'+(w.end-w.start).toFixed(6)+',', '/api/preview-proxy-file?'+new URLSearchParams({src,epoch,timeMs:String(w.timeMs),segment:'1'}));
      }
      res.setHeader('Content-Type','application/vnd.apple.mpegurl');
      res.end(lines.concat('#EXT-X-ENDLIST','').join('\n')); return;
    }
    if (url.searchParams.has('timeMs')) {
      const {path,timeMs} = chunkRequest(url,hit,deps);
      if (url.searchParams.has('segment')) {
        await deps.runDerivative(req,res,path,signal=>buildChunk(hit,path,timeMs/1000,signal,deps.atomicBuild));
      }
      if (!cachedChunk(path)) { deps.sendJson(res,404,{error:'VOD chunk is not ready'}); return; }
      const release = pinChunk(path);
      try { await deps.serveCached(req,res,path); } finally { release(); }
      return;
    }
    if (!existsSync(proxyPath)) {
      deps.sendJson(res, 404, { error: 'preview proxy is not ready' });
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    await deps.serveCached(req, res, proxyPath);
  } catch (error) {
    deps.handleError(res, 'preview-proxy-file', error);
  }
}
