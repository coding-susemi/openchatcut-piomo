import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { runPreviewProcess } from '../preview-proxy.ts';
import { GopIndex, probeVodSource } from './gopIndex.ts';

type Hit = { file: string; source: { size: number; mtimeMs: number } };
export const epochOf = (h: Hit['source']) => h.size + '-' + Math.floor(h.mtimeMs*1000);
async function assertCurrent(hit: Hit, signal: AbortSignal) {
  signal.throwIfAborted();
  if (epochOf(await stat(hit.file)) !== epochOf(hit.source)) throw Error('stale VOD source epoch');
}
const pins = new Map<string, number>();
export function pinChunk(path: string) {
  pins.set(path, (pins.get(path) ?? 0)+1);
  return () => { const n = pins.get(path)!-1; if (n) pins.set(path,n); else pins.delete(path); };
}
const records = new Map<string, { bytes: number; start: number; end: number; fps: number; sourcePts: number[]; chunkPts: number[] }>();
// Directory is dedicated to preview derivatives; count even chunks left by previous processes.
// Select and unlink in the same JS turn: an HTTP read cannot acquire a pin between them.
export function pruneChunks(dir: string, limit = Number(process.env.MEDIA_PROXY_MAX_BYTES) || 4*1024**3) {
  const files = readdirSync(dir).filter(n=>/\.vod-\d+\.(webm|mp4)$/.test(n)).flatMap(name=>{
    const path = join(dir,name); const s = statSync(path,{throwIfNoEntry:false});
    return s?.isFile() ? [{path, bytes:s.size, time:s.mtimeMs}] : [];
  }).sort((a,b)=>a.time-b.time);
  let total = files.reduce((s,f)=>s+f.bytes,0);
  for (const f of files) {
    if (total <= limit) break;
    if (pins.has(f.path)) continue;
    try { unlinkSync(f.path); records.delete(f.path); total -= f.bytes; } catch { /* busy; try the next oldest */ }
  }
  return total <= limit;
}
export function cachedChunk(path: string) {
  const r = records.get(path);
  return r && statSync(path,{throwIfNoEntry:false})?.size === r.bytes ? r : undefined;
}
const indexes = new Map<string,GopIndex>();
export function validateClockMap(duration: number, expected: number, fps: number, pts: number[], chunkPts: number[]) {
  if (!Number.isFinite(duration) || Math.abs(duration-expected) > 1/fps+0.025 || !pts.length || chunkPts.length !== pts.length
    || chunkPts.some((p,i)=>!Number.isFinite(p) || Math.abs((p-chunkPts[0])-(pts[i]-pts[0]))>0.002)) throw Error('chunk duration or PTS mismatch');
}
export async function buildChunk(hit: Hit, path: string, time: number, signal: AbortSignal,
  atomic: (path:string, write:(tmp:string)=>Promise<void>)=>Promise<void>) {
  await assertCurrent(hit,signal);
  const old = cachedChunk(path);
  if (old) return old;
  const key = hit.file + '#' + epochOf(hit.source);
  let index = indexes.get(key);
  if (!index) {
    index = new GopIndex(hit.file, await probeVodSource(hit.file, signal));
    if (indexes.size >= 128) indexes.delete(indexes.keys().next().value!);
    indexes.set(key,index);
  }
  const {start,end,key:gop,pts} = await index.window(time,signal);
  const {fps,alpha} = index.source;
  let chunkPts: number[] = [];
  const release = pinChunk(path);
  let published = false;
  try {
    await atomic(path, async tmp=>{
      const seek = Math.max(0,gop);
      await runPreviewProcess(ffmpegBin(),['-v','error','-nostdin','-y','-ss',String(seek),'-i',hit.file,
        '-ss',String(start-seek),'-t',String(end-start),'-map','0:v:0','-map','0:a:0?',
        '-vf',"scale='min(iw,1920)':'min(ih,1080)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-fps_mode','passthrough','-enc_time_base','1:90000',
        ...(path.endsWith('.webm') ? ['-c:v','libvpx-vp9','-deadline','realtime','-cpu-used','6','-pix_fmt',alpha?'yuva420p':'yuv420p','-auto-alt-ref','0','-c:a','libopus']
          : ['-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','-movflags','+faststart','-c:a','aac']),tmp],signal,120000);
      const { stdout } = await runPreviewProcess(ffprobeBin(),['-v','error','-select_streams','v:0','-show_frames','-show_format',
        '-show_entries','frame=best_effort_timestamp_time:format=duration','-of','json',tmp],signal,30000);
      const parsed = JSON.parse(stdout);
      chunkPts = parsed.frames.map((f:{best_effort_timestamp_time:string})=>Number(f.best_effort_timestamp_time));
      validateClockMap(Number(parsed.format.duration),end-start,fps,pts,chunkPts);
      await assertCurrent(hit,signal);
    });
    published = true;
    await assertCurrent(hit,signal);
    const bytes = (await stat(path)).size;
    if (!pruneChunks(dirname(path))) throw Error('VOD cache limit reached');
    const record = { bytes,start,end,fps,sourcePts:pts,chunkPts };
    records.set(path,record);
    return record;
  } catch (e) { if (published) await unlink(path).catch(()=>{}); records.delete(path); throw e; }
  finally { release(); }
}
