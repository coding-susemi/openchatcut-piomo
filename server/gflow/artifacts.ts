import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import ffprobe from '@ffprobe-installer/ffprobe';
import ffmpeg from 'ffmpeg-static';
import sharp from 'sharp';
import { resolveUploadFile, uploadDir, uploadNameOfSource } from '../media-dir.ts';
import type { GflowKind, GflowResultSnapshot } from './receipt-store.ts';

const formats = {
  image: { '.png': 'png_pipe', '.jpg': 'jpeg_pipe', '.jpeg': 'jpeg_pipe', '.webp': 'webp_pipe' },
  video: { '.mp4': 'mov', '.mov': 'mov', '.webm': 'webm' },
} as const;

async function probeMedia(file: string, kind: GflowKind): Promise<void> {
  const expected = Object.entries(formats[kind]).find(([ext]) => ext === extname(file).toLowerCase())?.[1];
  if (!expected) throw new Error('Unexpected Gflow artifact extension');
  if (kind === 'image') {
    const image = sharp(file, { failOn: 'warning', animated: true });
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height || `${metadata.format}_pipe` !== expected) {
      throw new Error('Gflow artifact failed image probe');
    }
    await image.stats(); // Decode pixels too: a header alone is not a landed image.
    return;
  }
  const { stdout } = await promisify(execFile)(ffprobe.path, [
    '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,nb_frames:format=format_name,duration,size', '-of', 'json', file,
  ], { timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true });
  const info = JSON.parse(stdout) as {
    streams?: { width?: number; height?: number; nb_frames?: string }[];
    format?: { format_name?: string; duration?: string; size?: string };
  };
  const duration = Number(info.format?.duration);
  const size = Number(info.format?.size);
  if (!(Number(info.streams?.[0]?.width) > 0 && Number(info.streams?.[0]?.height) > 0)
    || !info.format?.format_name?.split(',').includes(expected)
    || !(duration > 0 && duration <= 3600 && size > 0 && size <= 2 ** 31)) {
    throw new Error('Gflow artifact failed media probe');
  }
  // Fast-start files retain valid headers and duration even when half the packets are missing.
  if (!ffmpeg) throw new Error('No Gflow video decoder available');
  const decode = await promisify(execFile)(ffmpeg, [
    '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov,matroska,webm', '-i', file, '-map', '0:v:0', '-map', '0:a?',
    '-vsync', '0', '-progress', 'pipe:1', '-nostats', '-f', 'null', '-',
  ], { timeout: 120_000, maxBuffer: 256 * 1024, windowsHide: true });
  const frames = Number([...decode.stdout.matchAll(/^frame=(\d+)\s*$/gm)].at(-1)?.[1]);
  const declared = Number(info.streams?.[0]?.nb_frames);
  if (decode.stderr.trim() || !(frames > 0) || (declared > 0 && frames !== declared)) {
    throw new Error('Incomplete Gflow video decode');
  }
}

async function entry(path: string) {
  try { return await lstat(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Verify a published image without opening or cleaning its private staging directory. */
export async function verifyPublishedGflowImage(snapshot: GflowResultSnapshot): Promise<void> {
  const name = uploadNameOfSource(snapshot.source);
  const file = name && resolveUploadFile(name);
  const info = file ? await entry(file) : undefined;
  if (!file || !info?.isFile() || !info.size) throw new Error('Missing or unsafe published Gflow image');
  await probeMedia(file, 'image');
}

/** Private sibling of the final upload: rename stays on one filesystem. All paths
 * derive from the operation ID, never from the provider's media ID or file name. */
export class GflowArtifacts {
  private readonly root: string;
  private readonly probe: typeof probeMedia;
  constructor(root = uploadDir(), probe = probeMedia) {
    this.root = root;
    this.probe = probe;
  }

  private stem(id: string) {
    return `gflow-${createHash('sha256').update(id).digest('hex')}`;
  }

  stagePath(id: string) { return join(this.root, `.${this.stem(id)}.stage`); }

  private async ensureRoot() {
    await mkdir(this.root, { recursive: true });
    if (!(await lstat(this.root)).isDirectory()) throw new Error('Unsafe Gflow upload directory');
  }

  async prepare(id: string) {
    await this.ensureRoot();
    const stage = this.stagePath(id);
    await mkdir(stage, { recursive: true, mode: 0o700 });
    if (!(await lstat(stage)).isDirectory()) throw new Error('Unsafe Gflow staging directory');
    return stage;
  }

  async cleanup(id: string) {
    await this.ensureRoot();
    await rm(this.stagePath(id), { recursive: true, force: true });
  }

  async publish(id: string, kind: GflowKind, reportedPath?: string): Promise<GflowResultSnapshot | null> {
    await this.ensureRoot();
    const stage = this.stagePath(id);
    try {
      // Covers crash after atomic rename but before recording the result.
      for (const ext of Object.keys(formats[kind])) {
        const name = this.stem(id) + ext;
        const dst = join(this.root, name);
        const existing = await entry(dst);
        if (!existing) continue;
        if (!existing.isFile() || !existing.size) throw new Error('Unsafe published Gflow artifact');
        await this.probe(dst, kind);
        return { source: `/media/uploads/${name}`, bytes: existing.size, kind };
      }
      const dir = await entry(stage);
      if (!dir) return null;
      if (!dir.isDirectory()) throw new Error('Unsafe Gflow staging directory');
      const files = await readdir(stage, { withFileTypes: true });
      if (!files.length) return null;
      if (files.length !== 1 || !files[0]!.isFile()) throw new Error('Unsafe Gflow staging entries');
      const src = join(stage, files[0]!.name);
      if (reportedPath && resolve(stage, reportedPath) !== resolve(src)) {
        throw new Error('Gflow returned an unexpected artifact path');
      }
      const ext = extname(src).toLowerCase();
      if (!Object.hasOwn(formats[kind], ext)) throw new Error('Unexpected Gflow artifact extension');
      const stat = await lstat(src);
      if (!stat.isFile() || !stat.size || stat.nlink !== 1) throw new Error('Invalid Gflow artifact');
      await this.probe(src, kind);
      const after = await lstat(src);
      if (!after.isFile() || stat.ino !== after.ino || stat.size !== after.size
        || stat.mtimeMs !== after.mtimeMs || stat.nlink !== after.nlink
        || !(await lstat(stage)).isDirectory()) throw new Error('Gflow artifact changed during probe');
      const name = this.stem(id) + ext;
      await rename(src, join(this.root, name));
      return { source: `/media/uploads/${name}`, bytes: stat.size, kind };
    } finally {
      await this.cleanup(id);
    }
  }
}
