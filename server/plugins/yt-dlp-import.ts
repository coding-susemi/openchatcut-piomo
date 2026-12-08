import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { buildYtDlpArgs, isVideoPageHost, type YtDlpRange } from '../../shared/yt-dlp.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { resolveYtDlpExecutable, runYtDlp, resolveNodeRuntime } from './yt-dlp-binary.ts';

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const SKIPPED_EXTENSIONS = new Set(['.part', '.ytdl', '.temp', '.json']);

export class YtDlpImportError extends Error {
  readonly code: YtDlpFailureCode;

  constructor(message: string, options?: { cause?: unknown; code?: YtDlpFailureCode }) {
    super(message, { cause: options?.cause });
    this.name = 'YtDlpImportError';
    this.code = options?.code ?? 'ytdlp_failed';
  }
}

export type YtDlpFailureCode = 'ytdlp_failed' | 'members_only' | 'sign_in_required' | 'cookie_auth_required';

/** Failures a cookie/Firefox retry can plausibly fix. */
export function shouldRetryYtDlpWithCookies(code: YtDlpFailureCode): boolean {
  return code === 'members_only' || code === 'sign_in_required' || code === 'cookie_auth_required';
}

export interface YtDlpCookieAuth {
  /** Absolute path to the saved Netscape jar; never echoed to the client. */
  readonly cookiesFile?: string | null;
  readonly cookiesFromBrowser?: 'firefox' | null;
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

export function ytDlpFailure(
  stderr: string,
  stdout: string,
): { readonly code: YtDlpFailureCode; readonly message: string } {
  const output = `${stderr}\n${stdout}`.trim();
  // Rotated / invalidated cookies come first: YouTube emits this warning right
  // before falling back to "Join this channel...", so checking it early tells
  // the user *why* their Firefox/cookies.txt session failed instead of asking
  // them to add auth they already configured.
  if (/cookies are no longer valid|likely been rotated/i.test(output)) {
    return {
      code: 'cookie_auth_required',
      message: 'Your YouTube cookies expired or rotated in the browser. Sign in to YouTube in Firefox again and close the YouTube tab before importing, or export a fresh cookies.txt from a Private window.',
    };
  }
  // Members-only comes next: its error text is specific, and the generic
  // cookie branch below would otherwise swallow it into a vague sign-in hint.
  if (/members-only|members only|join this channel/i.test(output)) {
    return {
      code: 'members_only',
      message: 'This video is members-only. Add authentication in the URL import dialog (a cookies.txt export or Firefox sign-in) and try again.',
    };
  }
  // Windows Chrome/Edge store cookies behind App-Bound Encryption, which yt-dlp
  // cannot read — the remedy is a file export or Firefox, not a retry.
  if (/DPAPI|app-bound encryption|could not copy .*cookie|failed to decrypt|decrypt cookies/i.test(output)) {
    return {
      code: 'cookie_auth_required',
      message: 'The browser cookie store could not be read on this system. Use a cookies.txt file or Firefox sign-in instead.',
    };
  }
  if (/sign in to confirm|confirm you'?re not a bot|cookies are needed|use --cookies/i.test(output)) {
    return {
      code: 'sign_in_required',
      message: 'YouTube asked for a sign-in or bot check. Try again later, add authentication in the URL import dialog, use a different network, or download the file manually and import it.',
    };
  }
  if (/private video|video unavailable|not available in your country|removed by the uploader/i.test(output)) {
    return { code: 'ytdlp_failed', message: `The video is not downloadable from this network: ${tail(output, 3)}` };
  }
  if (/no supported javascript runtime|n challenge/i.test(output)) {
    return {
      code: 'ytdlp_failed',
      message: 'YouTube needs a JavaScript runtime to resolve this stream. Install Node.js (or run the app where node is on PATH) and retry.',
    };
  }
  if (/unsupported url|no video formats found/i.test(output)) {
    return { code: 'ytdlp_failed', message: `yt-dlp could not find a downloadable video at this URL: ${tail(output, 3)}` };
  }
  if (/ENOENT|not recognized as an internal or external command/i.test(output)) {
    return {
      code: 'ytdlp_failed',
      message: 'yt-dlp is not installed or cannot start. Run npm run sync:yt-dlp in development, or reinstall the app.',
    };
  }
  return { code: 'ytdlp_failed', message: tail(output) || 'yt-dlp failed without an error message' };
}

export function ytDlpFailureMessage(stderr: string, stdout: string): string {
  return ytDlpFailure(stderr, stdout).message;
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
  cookies?: YtDlpCookieAuth | null;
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
    const jsRuntime = resolveNodeRuntime();
    const args = buildYtDlpArgs({
      url: options.url,
      outputTemplate: join(directory, '%(title).80s-%(id)s.%(ext)s'),
      ffmpegPath: ffmpegBin(),
      range: options.range,
      proxyUrl: outboundProxyUrl(),
      cookiesFile: options.cookies?.cookiesFile ?? null,
      cookiesFromBrowser: options.cookies?.cookiesFromBrowser ?? null,
      jsRuntime,
      remoteComponents: jsRuntime ? 'ejs:github' : null,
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
      const failure = ytDlpFailure(result.stderr, result.stdout);
      throw new YtDlpImportError(failure.message, { code: failure.code });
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
