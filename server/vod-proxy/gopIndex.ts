import { ffprobeBin } from '../media-binaries.ts';
import { runPreviewProcess } from '../preview-proxy.ts';
import { requestCore } from '../media-core/client.ts';

export interface VodSource {
  duration: number; width: number; height: number; fps: number; origin: number; alpha: boolean;
}
export async function probeVodSource(file: string, signal: AbortSignal): Promise<VodSource & { codec: string }> {
  const { stdout } = await runPreviewProcess(ffprobeBin(), ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,width,height,avg_frame_rate,r_frame_rate,duration,pix_fmt:stream_tags=alpha_mode:format=duration,start_time',
    '-of', 'json', file], signal, 30000);
  const { streams, format } = JSON.parse(stdout);
  const s = streams?.[0];
  const rate = (v: string) => { const [n,d] = String(v).split('/').map(Number); return n / d; };
  const fps = rate(s?.avg_frame_rate) || rate(s?.r_frame_rate);
  const duration = Number(s?.duration) || Number(format?.duration);
  if (![fps, duration, s?.width, s?.height].every(n => Number.isFinite(n) && n > 0)) throw Error('invalid video metadata');
  return { duration, codec: s.codec_name ?? '', width: s.width, height: s.height, fps, origin: Number(format.start_time) || 0,
    alpha: /^(?:yuva|gbrap|rgba|argb|bgra|abgr|ya)/i.test(s.pix_fmt) || s.tags?.alpha_mode === '1' };
}

export function viewportWindow(time: number, duration: number) {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0 || time < 0 || time > duration) throw Error('invalid seek');
  return { start: Math.max(0, time - 4), end: Math.min(duration, time + 4) };
}

// Packet PTS (not DTS) is the presentation clock, including on B-frame and VFR inputs.
async function packets(file: string, from: number, to: number, origin: number, signal: AbortSignal) {
  const { stdout } = await runPreviewProcess(ffprobeBin(), ['-v','error','-select_streams','v:0',
    '-read_intervals', String(from + origin) + '%' + String(to + origin), '-show_packets',
    '-show_entries','packet=pts_time,flags','-of','csv=p=0', file], signal, 60000);
  return parseGopPackets(stdout,origin);
}
export function parseGopPackets(stdout:string, origin:number) {
  const rows = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const [raw, flags] = line.split(',');
    const pts = Number(raw) - origin;
    if (!raw || !Number.isFinite(pts) || !flags || !/^[KDC_Td]+$/.test(flags)) throw Error('invalid GOP index');
    return { pts, key: flags.includes('K') };
  });
  if (!rows.length) throw Error('empty GOP index');
  return rows.sort((a,b) => a.pts-b.pts);
}
// A VOD playlist describes the master clock without promising that every segment is cached.
// When the remainder is <4s, take a 4s opening segment so every subsequent
// center lies on the source and each requested window is exactly [t-4,t+4).
export function playlistWindows(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > 86400*31) throw Error('invalid VOD duration');
  const rem = duration % 8;
  let t = duration <= 8 ? Math.max(0,duration-4) : rem >= 4 ? rem-4 : rem > 0 ? 0 : 4;
  const windows = [];
  while (true) {
    const {start,end} = viewportWindow(t,duration);
    windows.push({start,end,timeMs:Math.round(t*1000)});
    if (end >= duration) return windows;
    t = Math.min(duration,end+4);
  }
}
export class GopIndex {
  private native?: Buffer;
  private attempted = false;
  private keys = new Set<number>();
  private seeded = false;
  readonly file: string;
  readonly source: VodSource;
  constructor(file: string, source: VodSource) { this.file=file; this.source=source; }
  async window(time: number, signal: AbortSignal) {
    const { duration, origin, fps } = this.source;
    const { start, end } = viewportWindow(time, duration);
    if (!this.attempted && /\.(?:mp4|mov|m4v)$/i.test(this.file)) {
      try {
        const { header, payload } = await requestCore('gopIndex', { path: this.file }, { signal });
        if (header.format === 'tick64le-sample32le' && header.ticksPerSecond === '254016000000'
          && payload.length && header.count === payload.length / 12) this.native = payload;
      } catch { signal.throwIfAborted(); } // Unsupported tables: use bounded ffprobe intervals.
      this.attempted = true;
    }
    if (this.native) {
      const rows = this.native;
      const ptsAt = (i: number) => Number(rows.readBigInt64LE(i * 12)) / 254016000000 - origin;
      let lo = 0, hi = rows.length / 12;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ptsAt(mid) < start - 0.000001) lo = mid + 1; else hi = mid;
      }
      const pts = [];
      for (let i = lo; i < rows.length / 12 && ptsAt(i) < end - 0.000001; ++i) pts.push(ptsAt(i));
      for (let i = Math.min(lo, rows.length / 12 - 1); pts.length && i >= 0; --i) {
        if (ptsAt(i) <= start + 0.000001 && rows.readUInt32LE(i * 12 + 8) >= 0x80000000
          && pts[0] - start <= Math.max(1, 2/fps)) return { start, end, key: ptsAt(i), pts };
      }
    }
    if (!this.seeded) {
      for (const t of new Set([0, duration/2, Math.max(0,duration-1)])) {
        const sample = await packets(this.file,t,Math.min(t+1,duration),origin,signal);
        for (const p of sample) if (p.key) this.keys.add(p.pts);
      }
      this.seeded = true;
    }
    // Include reorder slack beyond end, then clip by presentation time, not decode order.
    const rows = await packets(this.file,start,Math.min(duration,end+1),origin,signal);
    for (const p of rows) if (p.key) this.keys.add(p.pts);
    let key = -Infinity;
    for (const k of this.keys) if (k <= start + 0.000001 && k > key) key = k;
    const pts = rows.map(p=>p.pts).filter(p=>p >= start-0.000001 && p < end-0.000001);
    if (!Number.isFinite(key) || !pts.length || pts[0]-start > Math.max(1,2/fps)) throw Error('invalid GOP coverage');
    return { start, end, key, pts };
  }
}
