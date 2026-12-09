// Resolve timeline sources to the files an NLE should link, and where each
// file's own timeline starts, for one FCPXML export. `<mediaDir>/<name>` is
// only right for managed copies: an in-place reference (desktop file/folder/
// watched-folder/agent-path import) has no file there, just
// .references/<name>.json pointing at the user's original.
import { existsSync, readdirSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { sha256File } from '../shared/node-content-hash.ts';
import type { ExportMediaReference } from '../src/export/exportMediaPlan.ts';
import type {
  ExportMediaSource,
  ExportMediaSourceMap,
  ExportMediaStart,
} from '../shared/export-media-sources.ts';
import { isSafeUploadName, uploadNameOfSource, uploadReadDirs } from './media-dir.ts';
import {
  MEDIA_REFERENCE_DIRECTORY,
  recordedMediaReferenceSource,
  resolveMediaReference,
} from './media-references.ts';

/**
 * Working copies written beside a reference, named from the reference's stem:
 * the compatibility transcode (`<stem>.normalized.mp4`, from normalize-media and
 * directory import) and the transparent-MOV proxy (`<stem>.alpha.webm`).
 */
const DERIVED_SUFFIXES = ['.normalized.mp4', '.alpha.webm'] as const;

type ReferenceListing = (directory: string) => readonly string[];

/** Reference names recorded in one upload directory, read once per export. */
function cachedReferenceListing(): ReferenceListing {
  const cache = new Map<string, readonly string[]>();
  return (directory) => {
    const cached = cache.get(directory);
    if (cached) return cached;
    let entries: string[] = [];
    try {
      entries = readdirSync(join(directory, MEDIA_REFERENCE_DIRECTORY));
    } catch {
      // No references in this directory.
    }
    const names = entries
      .filter((entry) => entry.endsWith('.json'))
      .map((entry) => entry.slice(0, -'.json'.length))
      .filter((name) => isSafeUploadName(name));
    cache.set(directory, names);
    return names;
  };
}

/** Current location of a reference's source, else where it was recorded (offline). */
function referenceSource(directory: string, name: string): string | null {
  return resolveMediaReference(directory, name) ?? recordedMediaReferenceSource(directory, name);
}

/** The original behind a derived working copy, when exactly one reference owns its stem. */
function derivedOriginal(
  name: string,
  directories: readonly string[],
  listing: ReferenceListing,
): string | null {
  const suffix = DERIVED_SUFFIXES.find((candidate) => name.length > candidate.length && name.endsWith(candidate));
  if (!suffix) return null;
  const stem = name.slice(0, -suffix.length);
  const owners = directories.flatMap((directory) => listing(directory)
    .filter((reference) => reference === stem || reference.startsWith(`${stem}.`))
    .map((reference) => ({ directory, reference })));
  if (new Set(owners.map((owner) => owner.reference)).size !== 1) return null;
  for (const owner of owners) {
    const source = referenceSource(owner.directory, owner.reference);
    if (source) return source;
  }
  return null;
}

function unwrapProxy(source: string): string {
  if (!source.startsWith('/api/preview-proxy-file?')) return source;
  return new URL(source, 'http://localhost').searchParams.get('src') ?? '';
}
function masterCandidates(name: string, dirs: readonly string[]) {
  const suffix = DERIVED_SUFFIXES.find(s => name.endsWith(s));
  if (!suffix) return [];
  const stem = name.slice(0,-suffix.length);
  const refs = cachedReferenceListing();
  return [...new Set(dirs.flatMap(dir=>{
    let files: string[] = [];
    try { files = readdirSync(dir); } catch { /* offline directory */ }
    return [...files,...refs(dir)].filter(n=>isSafeUploadName(n) && basename(n,extname(n)) === stem
      && /\.(mov|avi|mkv|mp4|m4v|webm|wmv|m2ts|ts|mpg|mpeg|mts|3gp|3g2)$/i.test(n));
  }))];
}

/** Where one /media/uploads source lives on disk, in upload read order. */
export function resolveExportMediaSource(
  source: string,
  directories: readonly string[],
  listing: ReferenceListing = cachedReferenceListing(),
): ExportMediaSource | null {
  const name = uploadNameOfSource(unwrapProxy(source));
  if (!name) return null;
  for (const directory of directories) {
    const local = join(directory, name);
    if (existsSync(local)) {
      let originalPath = derivedOriginal(name, directories, listing);
      if (!originalPath && DERIVED_SUFFIXES.some(s=>name.endsWith(s))) {
        const matches = masterCandidates(name,directories);
        // With multiple references the stem is ambiguous, even if one is a less common video format.
        const stem = name.slice(0,-DERIVED_SUFFIXES.find(s=>name.endsWith(s))!.length);
        const refs = new Set(directories.flatMap(d=>listing(d).filter(n=>n.startsWith(stem+'.'))));
        if (matches.length===1 && !refs.size) originalPath=resolveExportMediaSource('/media/uploads/'+matches[0],directories,listing)?.path ?? null;
      }
      return originalPath ? { path: local, originalPath } : { path: local };
    }
    const referenced = resolveMediaReference(directory, name);
    if (referenced) return { path: referenced, originalPath: referenced };
  }
  const candidates = masterCandidates(name,directories);
  if (candidates.length === 1) return resolveExportMediaSource('/media/uploads/'+candidates[0],directories,listing);
  // A reference whose source moved still names the original, which an NLE
  // can offer to relink; the upload name itself never existed as a file.
  for (const directory of directories) {
    const recorded = recordedMediaReferenceSource(directory, name);
    if (recorded) return { path: recorded, originalPath: recorded };
  }
  return null;
}

/**
 * A file's embedded start, null when it has none; rejects when the file cannot
 * be read. Production passes media-timecode.ts's ffprobe reader.
 */
export type StartProbe = (path: string) => Promise<ExportMediaStart | null>;

type Identity = { id?: string; src?: string; kind?: string; sourceFilename?: string; sourceContentHash?: string;
  sourceSize?: number; sourceModifiedAt?: number; sourceAssetId?: string };
type IdentityContainer = {id?:string; items?:Identity[]; assets?:Identity[]; timelines?:IdentityContainer[]};
export function exportMasterResolver(snapshot: unknown, dirs: readonly string[], lookup: (name:string)=>string|null,
  reference: (name:string)=>string|null, hydrate: (name:string)=>Promise<string|null>) {
  const root = (snapshot ?? {}) as IdentityContainer;
  const timelines = root.timelines ?? [root];
  const assets = [...(root.assets ?? []), ...timelines.flatMap(t=>t.assets??[])];
  const hashes = new Map<string,Promise<string>>();
  return async (r:ExportMediaReference) => {
    const source = unwrapProxy(r.source);
    let name = uploadNameOfSource(source);
    if (!name) return r.source;
    const timeline = timelines.find(t=>t.id===r.timelineId) ?? root;
    const item = timeline.items?.find(i=>i.id===r.itemId);
    const primary = r.field === 'src' && (item?.kind === 'audio' || item?.kind === 'video');
    const asset = primary ? assets.find(a=>a.id === (r.assetId ?? item.sourceAssetId)) ?? assets.find(a=>a.src===source) : undefined;
    const identities = primary ? [item,asset].filter((i): i is Identity=>!!i) : [];
    const filename = identities.find(i=>i.sourceFilename)?.sourceFilename;
    const relink = () => { throw Error('Please relink the original master: '+(filename ?? name)); };
    const suffix = DERIVED_SUFFIXES.find(s=>name!.endsWith(s));
    if (suffix) {
      const extension = filename ? extname(filename) : suffix === '.alpha.webm' ? '.mov' : '';
      const candidates = extension ? [name.slice(0,-suffix.length)+extension.toLowerCase()] : masterCandidates(name,dirs);
      if (candidates.length !== 1 || !isSafeUploadName(candidates[0])) return relink();
      name = candidates[0];
    }
    if (identities.some(i=>i.sourceFilename && extname(i.sourceFilename).toLowerCase() !== extname(name!).toLowerCase())) return relink();
    if (identities.some(i=>i.sourceContentHash || i.sourceSize !== undefined || i.sourceModifiedAt !== undefined) || suffix) {
      const path = lookup(name) ?? await hydrate(name);
      if (!path) return relink();
      const s = await stat(path);
      for (const i of identities) {
        if (i.sourceSize !== undefined && i.sourceSize !== s.size) return relink();
        if (i.sourceContentHash) {
          if (!hashes.has(path)) hashes.set(path,sha256File(path));
          if (await hashes.get(path) !== i.sourceContentHash.toLowerCase()) return relink();
        } else if (i.sourceModifiedAt !== undefined && reference(name) && Math.abs(s.mtimeMs-i.sourceModifiedAt)>1) return relink();
      }
    }
    return suffix ? '/media/uploads/'+name : source;
  };
}
/** As StartProbe, with undefined for a file that could not be read in time. */
type RequestStartProbe = (path: string) => Promise<ExportMediaStart | null | undefined>;

const PROBE_CONCURRENCY = 4;
/** Past this, remaining files export without a start rather than stall the export. */
const PROBE_BUDGET_MS = 20_000;

/** One probe per file per request, a few at a time, within the request's budget. */
function requestStartProbe(probe: StartProbe): RequestStartProbe {
  const cache = new Map<string, Promise<ExportMediaStart | null | undefined>>();
  const waiting: Array<() => void> = [];
  const deadline = Date.now() + PROBE_BUDGET_MS;
  let active = 0;
  const acquire = async (): Promise<void> => {
    if (active < PROBE_CONCURRENCY) {
      active += 1;
      return;
    }
    // release() hands its slot straight to the next waiter.
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  const run = async (path: string): Promise<ExportMediaStart | null | undefined> => {
    await acquire();
    try {
      return Date.now() > deadline ? undefined : await probe(path);
    } catch {
      return undefined;
    } finally {
      release();
    }
  };
  return (path) => {
    const cached = cache.get(path);
    if (cached) return cached;
    const pending = run(path);
    cache.set(path, pending);
    return pending;
  };
}

/**
 * Attach embedded starts. The original's own start when it can be read; an
 * offline or unreadable original is described by its working copy, because
 * normalization and plain copies keep the timecode track.
 */
async function withStarts(location: ExportMediaSource, probe: RequestStartProbe): Promise<ExportMediaSource> {
  const { path, originalPath } = location;
  const [pathStart, ownStart] = await Promise.all([
    path && existsSync(path) ? probe(path) : undefined,
    originalPath && originalPath !== path && existsSync(originalPath) ? probe(originalPath) : undefined,
  ]);
  const originalStart = ownStart === undefined ? pathStart : ownStart;
  return {
    ...location,
    ...(pathStart ? { pathStart } : {}),
    ...(originalPath && originalStart ? { originalStart } : {}),
  };
}

/** Resolve every distinct source and its start; unresolvable ones are left out. */
export async function resolveExportMediaSources(
  sources: readonly string[],
  probe: StartProbe,
  directories: readonly string[] = uploadReadDirs(),
): Promise<ExportMediaSourceMap> {
  const listing = cachedReferenceListing();
  const startOf = requestStartProbe(probe);
  const located = [...new Set(sources)].flatMap((source) => {
    const location = resolveExportMediaSource(source, directories, listing);
    return location ? [[source, location] as const] : [];
  });
  return Object.fromEntries(await Promise.all(located.map(
    async ([source, location]) => [source, await withStarts(location, startOf)] as const,
  )));
}
