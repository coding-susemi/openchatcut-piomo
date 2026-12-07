import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { buildYtDlpArgs, isVideoPageHost, type YtDlpRange } from '../../shared/yt-dlp.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { resolveYtDlpExecutable, runYtDlp } from './yt-dlp-binary.ts';

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const SKIPPED_EXTENSIONS = new Set(['.part', '.ytdl', '.temp', '.json']);

export class YtDlpImportError extends Error {
  readonly code = 'ytdlp_failed';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'YtDlpImportError';
  }
}

export interface YtDlpDownload {
  readonly filePath: string;
  readonly filename: string;
  readonly bytes: number;
  cleanup(): Promise<void>;
}

export function shouldUseYtDlp(url: string, range: YtDlpRange | null): boolean {
  return range !== null || isVideoPageHost(url);
}

function tail(value: string, lines = 8): string {
  return value.trim().split(/\r?\n/).slice(-lines).join('\n');
}

export function ytDlpFailureMessage(stderr: string, stdout: string): string {
  const output = `${stderr}\n${stdout}`.trim();
  if (/sign in to confirm|confirm you'?re not a bot|cookies/i.test(output)) {
    return 'YouTube asked for a sign-in or bot check. Try again later, use a different network, or download the file manually and import it.';
  }
  if (/private video|video unavailable|not available in your country|removed by the uploader/i.test(output)) {
    return `The video is not downloadable from this network: ${tail(output, 3)}`;
  }
  if (/unsupported url|no video formats found/i.test(output)) {
    return `yt-dlp could not find a downloadable video at this URL: ${tail(output, 3)}`;
  }
  if (/ENOENT|not recognized as an internal or external command/i.test(output)) {
    return 'yt-dlp is not installed or cannot start. Run npm run sync:yt-dlp in development, or reinstall the app.';
  }
  return tail(output) || 'yt-dlp failed without an error message';
}

async function downloadedFile(directory: string): Promise<{ filePath: string; bytes: number }> {
  let best: { filePath: string; bytes: number } | null = null;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const filePath = join(directory, entry.name);
    const dot = entry.name.lastIndexOf('.');
    const extension = dot >= 0 ? entry.name.slice(dot).toLowerCase() : '';
    if (SKIPPED_EXTENSIONS.has(extension) || entry.name.endsWith('.part')) continue;
    const info = await stat(filePath).catch(() => null);
    if (!info || info.size === 0) continue;
    if (!best || info.size > best.bytes) best = { filePath, bytes: info.size };
  }
  if (!best) throw new YtDlpImportError('yt-dlp finished but produced no media file');
  return best;
}

export async function downloadWithYtDlp(options: {
  url: string;
  range: YtDlpRange | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<YtDlpDownload> {
  const directory = await mkdtemp(join(tmpdir(), 'occ-ytdlp-'));
  try {
    const executable = await resolveYtDlpExecutable();
    if (!existsSync(executable)) {
      throw new YtDlpImportError('yt-dlp is not installed; run npm run sync:yt-dlp in development or reinstall the app.');
    }
    const { outboundProxyUrl } = await import('../outbound-proxy.ts');
    const args = buildYtDlpArgs({
      url: options.url,
      outputTemplate: join(directory, '%(title).80s-%(id)s.%(ext)s'),
      ffmpegPath: ffmpegBin(),
      range: options.range,
      proxyUrl: outboundProxyUrl(),
    });
    let result;
    try {
      result = await runYtDlp(executable, args, {
        timeoutMs: options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
        signal: options.signal,
      });
    } catch (error) {
      throw new YtDlpImportError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
    if (result.code !== 0) {
      throw new YtDlpImportError(ytDlpFailureMessage(result.stderr, result.stdout));
    }
    const { filePath, bytes } = await downloadedFile(directory);
    return {
      filePath,
      filename: basename(filePath),
      bytes,
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
