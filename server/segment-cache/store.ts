import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { derivativeQueue } from '../derivative-queue.ts';
import { probeSegment, validateSpec, type SegmentSpec } from './renderer.ts';

const ext = (s: SegmentSpec) => s.kind === 'video' ? 'mp4' : 'wav';
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
type Build = (part: string, signal: AbortSignal) => Promise<void>;
type Proof = { fingerprint: string; format: string; accessed: number };

export class SegmentPreviewStore {
  private pins = new Map<string, number>();
  private proofs = new Map<string, Proof>();
  private writers = new Map<string, Promise<void>>();
  private pruning?: Promise<void>;
  readonly dir: string;
  readonly activePreviewPaths: Set<string>;
  constructor(dir: string, activePreviewPaths = new Set<string>()) {
    this.dir = dir; this.activePreviewPaths = activePreviewPaths;
  }
  private file(s: SegmentSpec) {
    return join(this.dir, `${s.colorPipeline}-${s.cacheKey}.${ext(s)}`);
  }
  private pin(path: string) {
    this.activePreviewPaths.add(path);
    this.pins.set(path, (this.pins.get(path) ?? 0) + 1);
    return () => {
      const n = this.pins.get(path)! - 1;
      if (n) this.pins.set(path, n);
      else { this.pins.delete(path); this.activePreviewPaths.delete(path); }
    };
  }
  private async valid(s: SegmentSpec, path: string, signal: AbortSignal) {
    const info = await stat(path, { bigint: true }).catch(e => { if (code(e) === 'ENOENT') return null; throw e; });
    if (!info?.isFile()) return false;
    const fingerprint = `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}`;
    const format = `${s.width}:${s.height}:${s.fps}`;
    const proof = this.proofs.get(path);
    if (proof?.fingerprint === fingerprint && proof.format === format) { proof.accessed = Date.now(); return true; }
    this.proofs.delete(path);
    const valid = await probeSegment(s, path, signal).catch(() => false);
    signal.throwIfAborted();
    if (valid) this.proofs.set(path, { fingerprint, format, accessed: Date.now() });
    return valid;
  }
  async read(s: SegmentSpec, signal: AbortSignal, consume: (path: string) => Promise<void>) {
    await validateSpec(s);
    const path = this.file(s), release = this.pin(path);
    try {
      if (!await this.valid(s, path, signal)) return false;
      signal.throwIfAborted();
      await consume(path);
      return true;
    } finally { release(); }
  }
  async ensure(s: SegmentSpec, signal: AbortSignal, build: Build) {
    await validateSpec(s);
    signal.throwIfAborted();
    const path = this.file(s);
    const job = derivativeQueue.acquire(path, async abort => {
      // A queue lease becomes unjoinable immediately on abort. Its retry may
      // start while the old writer is still rolling back its rename.
      const previous = this.writers.get(path);
      let unlock!: () => void;
      const finished = new Promise<void>(done => { unlock = done; });
      this.writers.set(path, finished);
      const release = this.pin(path);
      const part = `${path}.${randomUUID()}.part`;
      try {
        await previous;
        abort.throwIfAborted();
        if (await this.valid(s, path, abort)) return;
        await mkdir(this.dir, { recursive: true });
        await build(part, abort);
        abort.throwIfAborted();
        if (!await probeSegment(s, part, abort)) throw Error('segment failed media validation');
        abort.throwIfAborted();
        await rename(part, path);
        if (abort.aborted) { await rm(path, { force: true }); abort.throwIfAborted(); }
        // Seed the verified stat proof after publication; no second decode on a warm lookup.
        const info = await stat(path, { bigint: true });
        if (abort.aborted) { await rm(path, { force: true }); abort.throwIfAborted(); }
        this.proofs.set(path, { fingerprint: `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}`,
          format: `${s.width}:${s.height}:${s.fps}`, accessed: Date.now() });
      } finally {
        try { await rm(part, { force: true }); } finally {
          release(); unlock();
          if (this.writers.get(path) === finished) this.writers.delete(path);
        }
      }
    });
    signal.addEventListener('abort', job.release, { once: true });
    try { await job.promise; signal.throwIfAborted(); }
    finally { signal.removeEventListener('abort', job.release); job.release(); }
  }
  prune(maxBytes: number, remove = unlink) {
    return this.pruning ??= this.evict(maxBytes, remove).finally(() => { this.pruning = undefined; });
  }
  private async evict(maxBytes: number, remove: typeof unlink) {
    const names = await readdir(this.dir).catch(e => { if (code(e) === 'ENOENT') return []; throw e; });
    const entries = await Promise.all(names.filter(n => /^(linear-f32|srgb-legacy)-[a-f0-9]{64}\.(mp4|wav)$/.test(n))
      .map(async name => {
        const path = join(this.dir, name), info = await stat(path).catch(() => null);
        return { path, bytes: info?.size ?? 0, time: this.proofs.get(path)?.accessed ?? info?.mtimeMs ?? 0 };
      }));
    let size = entries.reduce((n, e) => n + e.bytes, 0);
    for (const e of entries.sort((a, b) => a.time - b.time)) {
      if (size <= maxBytes) break;
      if (this.activePreviewPaths.has(e.path)) continue;
      try { await remove(e.path); } catch (error) {
        if (['EBUSY', 'EPERM'].includes(code(error) ?? '')) continue;
        if (code(error) !== 'ENOENT') throw error;
      }
      size -= e.bytes; this.proofs.delete(e.path);
    }
  }
}
