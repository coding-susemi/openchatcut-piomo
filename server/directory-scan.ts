import { basename, isAbsolute, join, relative } from 'node:path';
import { realpath } from 'node:fs/promises';
import { CoreError, requestCore } from './media-core/client.ts';
import {
  DIRECTORY_SCAN_MAX_FILES, DIRECTORY_SCAN_MAX_DEPTH, DIRECTORY_SCAN_MAX_ENTRIES,
  DirectoryScanLimitError, type DirectoryScanProgress,
} from '../shared/directory-scan.ts';
import { DirectoryImportCancelledError, directoryMediaKind } from './directory-watch-import.ts';
import type { DirectoryEntry } from './directory-watch-handle.ts';

export interface DirectoryScanDependencies {
  readonly readdir: (path: string) => Promise<readonly DirectoryEntry[]>;
  readonly iterateEntries?: (path: string) => AsyncIterable<DirectoryEntry>;
}

export interface ScanCandidate {
  readonly path: string;
  readonly name: string;
}

export async function scanImportDirectory(
  root: string,
  dependencies: DirectoryScanDependencies,
  cancelled: () => boolean = () => false,
  _reportFileError: (error: unknown) => void = () => undefined,
  onProgress: (progress: DirectoryScanProgress) => void = () => undefined,
  mediaOnly = false,
): Promise<readonly ScanCandidate[]> {
  // Only a watch backed by the actual Node filesystem can be enumerated in
  // another process. Virtual/injected entry iterators must run on their owner.
  if (dependencies.iterateEntries && 'realpath' in dependencies && dependencies.realpath === realpath && isAbsolute(root)) {
    const controller = new AbortController();
    const check = () => { if (cancelled()) controller.abort(new DirectoryImportCancelledError()); };
    check();
    const timer = setInterval(check, 20);
    try {
      const { header, payload } = await requestCore('directoryIndex', { path: root, mediaOnly }, { signal: controller.signal });
      const rows: ScanCandidate[] = JSON.parse(payload.toString('utf8'));
      if (!Array.isArray(rows) || rows.some(r => !r || typeof r.path !== 'string' || basename(r.path) !== r.name
        || !isAbsolute(r.path) || /^(?:\.\.(?:[/\\]|$))/.test(relative(root, r.path)) || isAbsolute(relative(root, r.path)))
        || typeof header.scannedEntries !== 'number' || typeof header.mediaFiles !== 'number') throw Error('invalid directory reply');
      onProgress({ scannedEntries: header.scannedEntries, mediaFiles: header.mediaFiles });
      check();
      controller.signal.throwIfAborted();
      return rows.sort((a,b) => a.path.localeCompare(b.path));
    } catch (e) {
      check();
      controller.signal.throwIfAborted();
      if (e instanceof CoreError && e.code === 'limit_reached') {
        if (e.message === 'directory depth') throw new DirectoryScanLimitError('depth', DIRECTORY_SCAN_MAX_DEPTH);
        if (e.message === 'media files') throw new DirectoryScanLimitError('files', DIRECTORY_SCAN_MAX_FILES);
        if (e.message === 'directory entries') throw new DirectoryScanLimitError('entries', DIRECTORY_SCAN_MAX_ENTRIES);
        throw e;
      }
      // Do not retry a changed/inaccessible directory with a weaker walker.
      if (e instanceof CoreError && ['invalid_input','io_error'].includes(e.code)) throw e;
    } finally { clearInterval(timer); }
  }
  const queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
  const candidates: ScanCandidate[] = [];
  let scannedEntries = 0;
  let mediaFiles = 0;
  for (let index = 0; index < queue.length; index += 1) {
    if (cancelled()) throw new DirectoryImportCancelledError();
    const current = queue[index];
    // Production uses opendir so a very wide folder is not first buffered in full.
    // Tests and existing one-shot callers can retain their readdir adapter.
    const entries = dependencies.iterateEntries
      ? dependencies.iterateEntries(current.path)
      : await dependencies.readdir(current.path);
    if (cancelled()) throw new DirectoryImportCancelledError();
    for await (const entry of entries) {
      if (cancelled()) throw new DirectoryImportCancelledError();
      if (++scannedEntries > DIRECTORY_SCAN_MAX_ENTRIES) {
        throw new DirectoryScanLimitError('entries', DIRECTORY_SCAN_MAX_ENTRIES);
      }
      if (scannedEntries % 128 === 0) {
        onProgress({ scannedEntries, mediaFiles });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (cancelled()) throw new DirectoryImportCancelledError();
      }
      if (entry.isSymbolicLink()) continue;
      const path = join(current.path, entry.name);
      if (entry.isDirectory()) {
        if (current.depth >= DIRECTORY_SCAN_MAX_DEPTH) {
          throw new DirectoryScanLimitError('depth', DIRECTORY_SCAN_MAX_DEPTH);
        }
        queue.push({ path, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        const isMedia = Boolean(directoryMediaKind(entry.name));
        if (isMedia && ++mediaFiles > DIRECTORY_SCAN_MAX_FILES) {
          throw new DirectoryScanLimitError('files', DIRECTORY_SCAN_MAX_FILES);
        }
        if (isMedia || !mediaOnly) candidates.push({ path, name: entry.name });
      }
    }
  }
  if (cancelled()) throw new DirectoryImportCancelledError();
  onProgress({ scannedEntries, mediaFiles });
  if (cancelled()) throw new DirectoryImportCancelledError();
  return candidates.sort((left, right) => left.path.localeCompare(right.path));
}
