import type { ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { ProbeResult } from '../../shared/media-probe.ts';
import type { YtDlpRange } from '../../shared/yt-dlp.ts';
import { sha256File } from '../../shared/node-content-hash.ts';
import { uploadDir } from '../media-dir.ts';
import { UploadTooLargeError } from '../r2.ts';
import { probeImportedFile } from './import-probe.ts';
import { sendJson } from './upload-route-http.ts';
import { mirrorUpload } from './upload-route-storage.ts';
import { downloadWithYtDlp, YtDlpImportError, type YtDlpDownload } from './yt-dlp-import.ts';

type Logger = ViteDevServer['config']['logger'];

interface SavedDownload {
  name: string;
  bytes: number;
  contentHash: string;
  probe?: ProbeResult;
  filename: string;
}

async function saveDownloadedImport(
  downloaded: YtDlpDownload,
  maxBytes: number,
  logger: Logger,
): Promise<SavedDownload | { error: string }> {
  if (downloaded.bytes > maxBytes) throw new UploadTooLargeError(maxBytes);
  const probed = await probeImportedFile(downloaded.filePath, downloaded.filename);
  if ('error' in probed) return { error: probed.error };
  const directory = uploadDir();
  await mkdir(directory, { recursive: true });
  const extension = extname(downloaded.filename).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.mp4';
  const name = `${randomUUID()}${extension}`;
  const partPath = join(directory, `.${name}.part`);
  const finalPath = join(directory, name);
  try {
    await copyFile(downloaded.filePath, partPath);
    await rename(partPath, finalPath);
  } catch (error) {
    await unlink(partPath).catch(() => undefined);
    throw error;
  }
  const contentHash = await sha256File(finalPath);
  await mirrorUpload(name, finalPath, undefined, logger, 'yt-dlp→R2');
  return {
    name,
    bytes: downloaded.bytes,
    contentHash,
    probe: probed.probe ?? undefined,
    filename: downloaded.filename,
  };
}

export async function importThroughYtDlp(
  url: string,
  range: YtDlpRange | null,
  nameHint: string | undefined,
  maxBytes: number,
  res: ServerResponse,
  logger: Logger,
): Promise<void> {
  let downloaded: YtDlpDownload;
  try {
    downloaded = await downloadWithYtDlp({ url, range });
  } catch (error) {
    if (error instanceof YtDlpImportError) {
      sendJson(res, 200, { ok: false, error: error.message, code: error.code });
      return;
    }
    throw error;
  }
  try {
    const saved = await saveDownloadedImport(downloaded, maxBytes, logger);
    if ('error' in saved) {
      sendJson(res, 200, { ok: false, error: saved.error, code: 'not_media' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      path: `/media/uploads/${saved.name}`,
      bytes: saved.bytes,
      contentHash: saved.contentHash,
      filename: nameHint?.trim() || saved.filename,
      sourceUrl: url,
      range: range ?? undefined,
      probe: saved.probe,
    });
  } finally {
    await downloaded.cleanup();
  }
}
