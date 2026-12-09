import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clampHighlightMaxResults, clampHighlightPad,
  HIGHLIGHT_DEFAULT_MAX_RESULTS, HIGHLIGHT_DEFAULT_PAD_AFTER_SECONDS,
  HIGHLIGHT_DEFAULT_PAD_BEFORE_SECONDS,
  type VideoHighlightsResponse,
} from '../../shared/yt-highlights.ts';
import { isVideoPageHost, isYtDlpCookieMode, type YtDlpCookieMode } from '../../shared/yt-dlp.ts';
import { assertPublicHttpUrl, UnsafePublicUrlError } from '../safe-public-fetch.ts';
import { scrubInternalPaths } from '../error-scrub.ts';
import { CoreError } from '../media-core/client.ts';
import { scoreTracks } from '../media-core/highlights.ts';
import { UploadTooLargeError } from '../r2.ts';
import { autoCookieAuth, resolveCookieAuth } from './yt-dlp-cookies.ts';
import { resolveNodeRuntime, resolveYtDlpExecutable, runYtDlp } from './yt-dlp-binary.ts';
import { ytDlpFailure, type YtDlpCookieAuth, type YtDlpFailureCode } from './yt-dlp-import.ts';
import { readBody, sendError, sendJson } from './upload-route-http.ts';
import {
  asObject, finiteNumber, summarizeHighlights,
  type HighlightSummaryOptions, type Json, type ParsedHighlightSources,
} from './yt-dlp-highlight-signals.ts';

const SCAN_TIMEOUT_MS = 45_000;
const SUBTITLE_LANGS = 'live_chat,ko,en';
const MAX_CHAT_BYTES = 64 * 1024 * 1024;
const MAX_CAPTION_BYTES = 16 * 1024 * 1024;
const AUTO_AUTH_MISSING_MESSAGE = 'This video needs a YouTube sign-in. Install Firefox and sign in to YouTube once, or add a cookies.txt file; the next scan will use it automatically.';

type HighlightFailureCode = YtDlpFailureCode | 'auth_setup_required' | 'no_lightweight_signals';

function isCookieRetryable(code: HighlightFailureCode): boolean {
  return code === 'members_only' || code === 'sign_in_required' || code === 'cookie_auth_required';
}

export class YtDlpHighlightError extends Error {
  readonly code: HighlightFailureCode;

  constructor(message: string, options?: { cause?: unknown; code?: HighlightFailureCode }) {
    super(message, { cause: options?.cause });
    this.name = 'YtDlpHighlightError';
    this.code = options?.code ?? 'ytdlp_failed';
  }
}

export interface HighlightScanArgsInput {
  readonly url: string;
  readonly directory: string;
  readonly cookies?: YtDlpCookieAuth | null;
  readonly proxyUrl?: string | null;
  readonly jsRuntime?: string | null;
  readonly remoteComponents?: string | null;
  readonly subtitleLangs?: string;
}

export function buildHighlightScanArgs(input: HighlightScanArgsInput): string[] {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--ignore-errors',
    '--skip-download',
    '--write-info-json',
    '--write-subs',
    '--write-auto-subs',
    '--sub-langs', input.subtitleLangs ?? SUBTITLE_LANGS,
    '--sub-format', 'vtt/best',
    '--windows-filenames',
    '--no-mtime',
    '-o', join(input.directory, '%(title).80s-%(id)s.%(ext)s'),
  ];
  if (input.proxyUrl) args.push('--proxy', input.proxyUrl);
  if (input.cookies?.cookiesFile) args.push('--cookies', input.cookies.cookiesFile);
  else if (input.cookies?.cookiesFromBrowser) args.push('--cookies-from-browser', input.cookies.cookiesFromBrowser);
  if (input.jsRuntime) args.push('--js-runtimes', `node:${input.jsRuntime}`);
  if (input.remoteComponents) args.push('--remote-components', input.remoteComponents);
  args.push('--', input.url);
  return args;
}

async function readTextIfSmall(path: string, maxBytes: number): Promise<string> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size > maxBytes) return '';
  return readFile(path, 'utf8').catch(() => '');
}

function titleFromInfo(info: Json): string {
  return typeof info.title === 'string' && info.title.trim() ? info.title.trim() : 'Untitled video';
}

export async function readHighlightSources(
  directory: string,
  options: { readonly allowMissingInfo?: boolean; readonly scoreFiles?: boolean; readonly signal?: AbortSignal } = {},
): Promise<ParsedHighlightSources> {
  const files = await readdir(directory).catch(() => [] as string[]);
  const infoName = files.find((name) => name.endsWith('.info.json'));
  const chatName = files.find((name) => name.endsWith('.live_chat.json'));
  const captionNames = files.filter((name) => /\.(vtt|srt)$/i.test(name));
  let info: Json | null = null;
  if (infoName) {
    try {
      info = asObject(JSON.parse(await readFile(join(directory, infoName), 'utf8')));
    } catch {
      info = null;
    }
  }
  if (!info && !(options.allowMissingInfo && (chatName || captionNames.length > 0))) {
    throw new YtDlpHighlightError(
      infoName
        ? 'yt-dlp produced unreadable metadata for this video'
        : 'yt-dlp produced no metadata for this video',
    );
  }
  // Legacy small-source callers use the raw captions. An oversized source
  // must take the scoring path even when the caller didn't request it.
  const large = !options.scoreFiles && (await Promise.all([
    ...(chatName ? [[chatName, MAX_CHAT_BYTES] as const] : []),
    ...captionNames.map(name => [name, MAX_CAPTION_BYTES] as const),
  ].map(async ([name, cap]) => ((await stat(join(directory, name)).catch(() => null))?.size ?? 0) > cap))).some(Boolean);
  const scored = (options.scoreFiles || large) && (chatName || captionNames.length)
    ? (await scoreTracks(chatName && join(directory, chatName), captionNames.map(n => join(directory, n)), options.signal)).value
    : undefined;
  const captions = scored ? [] : await Promise.all(
    captionNames.map((name) => readTextIfSmall(join(directory, name), MAX_CAPTION_BYTES)),
  );
  const fallbackName = (chatName ?? captionNames[0] ?? '')
    .replace(/\.(live_chat\.json|(?:[a-z]{2,3}(?:-[A-Za-z0-9]+)*\.)?(?:vtt|srt))$/i, '')
    .trim();
  return {
    title: info ? titleFromInfo(info) : (fallbackName || 'Untitled video'),
    durationSeconds: info ? (finiteNumber(info.duration) ?? 0) : 0,
    heatmap: info && Array.isArray(info.heatmap) ? info.heatmap : [],
    scored,
    liveChat: chatName && !scored ? await readTextIfSmall(join(directory, chatName), MAX_CHAT_BYTES) : '',
    captions: captions.filter(Boolean),
  };
}

function hasAnyHighlightSignal(sources: ParsedHighlightSources): boolean {
  return !!sources.scored?.bytesRead || sources.heatmap.length > 0 || sources.liveChat.length > 0 || sources.captions.length > 0;
}

async function runScan(
  url: string,
  cookies: YtDlpCookieAuth | null,
  timeoutMs: number,
  signal?: AbortSignal,
  download = runYtDlp,
): Promise<ParsedHighlightSources> {
  const directory = await mkdtemp(join(tmpdir(), 'occ-yt-highlights-'));
  try {
    const executable = await resolveYtDlpExecutable();
    if (!existsSync(executable)) {
      throw new YtDlpHighlightError('yt-dlp is not installed; run npm run sync:yt-dlp in development or reinstall the app.');
    }
    const { outboundProxyUrl } = await import('../outbound-proxy.ts');
    const jsRuntime = resolveNodeRuntime();
    let result;
    try {
      result = await download(executable, buildHighlightScanArgs({
        url,
        directory,
        cookies,
        proxyUrl: outboundProxyUrl(),
        jsRuntime,
        remoteComponents: jsRuntime ? 'ejs:github' : null,
      }), { timeoutMs, signal });
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      throw new YtDlpHighlightError(
        /timed out/i.test(message)
          ? 'The highlight scan timed out after 45 seconds. Try again, or import a section manually.'
          : message,
        { cause: error },
      );
    }
    // yt-dlp can exit non-zero when one optional subtitle track hits HTTP 429
    // after live_chat / primary captions already succeeded on disk. Keep any
    // extracted lightweight signals before failing on stderr.
    const partial = await readHighlightSources(directory, { allowMissingInfo: true, scoreFiles: true, signal }).catch(error => {
      signal?.throwIfAborted();
      if (!(error instanceof YtDlpHighlightError)) throw error;
      return null;
    });
    if (partial && hasAnyHighlightSignal(partial)) {
      return partial;
    }
    if (result.code !== 0) {
      const failure = ytDlpFailure(result.stderr, result.stdout);
      throw new YtDlpHighlightError(failure.message, { code: failure.code });
    }
    return await readHighlightSources(directory, { scoreFiles: true, signal });
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface ScanVideoHighlightsInput extends HighlightSummaryOptions {
  readonly url: string;
  readonly cookieMode: YtDlpCookieMode;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export async function scanVideoHighlights(input: ScanVideoHighlightsInput, download = runYtDlp): Promise<VideoHighlightsResponse> {
  try { return await scanDownloaded(input, download); } catch (error) {
    if (error instanceof CoreError && error.code === 'limit_reached') {
      return { ok: false, code: error.code, error: error.message };
    }
    throw error;
  }
}

async function scanDownloaded(input: ScanVideoHighlightsInput, download: typeof runYtDlp): Promise<VideoHighlightsResponse> {
  const timeoutMs = input.timeoutMs ?? SCAN_TIMEOUT_MS;
  let sources: ParsedHighlightSources;
  if (input.cookieMode === 'auto') {
    try {
      sources = await runScan(input.url, null, timeoutMs, input.signal, download);
    } catch (error) {
      if (!(error instanceof YtDlpHighlightError) || !isCookieRetryable(error.code)) throw error;
      const fallback = await autoCookieAuth();
      if (!fallback) throw new YtDlpHighlightError(AUTO_AUTH_MISSING_MESSAGE, { code: 'auth_setup_required' });
      try {
        sources = await runScan(input.url, fallback, timeoutMs, input.signal, download);
      } catch (retryError) {
        if (retryError instanceof YtDlpHighlightError && retryError.code === 'cookie_auth_required') {
          throw retryError;
        }
        if (retryError instanceof YtDlpHighlightError && isCookieRetryable(retryError.code)) {
          throw new YtDlpHighlightError(AUTO_AUTH_MISSING_MESSAGE, {
            cause: retryError, code: 'auth_setup_required',
          });
        }
        throw retryError;
      }
    }
  } else {
    let cookies: YtDlpCookieAuth | null = null;
    if (input.cookieMode !== 'none') {
      const resolved = resolveCookieAuth(input.cookieMode);
      if ('error' in resolved) {
        throw new YtDlpHighlightError(resolved.error, { code: 'auth_setup_required' });
      }
      cookies = resolved;
    }
    sources = await runScan(input.url, cookies, timeoutMs, input.signal, download);
  }
  return summarizeHighlights(sources, input);
}

interface HighlightRequestBody {
  readonly url?: unknown;
  readonly padBeforeSeconds?: unknown;
  readonly padAfterSeconds?: unknown;
  readonly maxResults?: unknown;
  readonly cookieMode?: unknown;
}

export async function handleYtDlpHighlights(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendError(res, 405, 'method not allowed — use POST');
    return;
  }
  try {
    let body: HighlightRequestBody = {};
    const raw = await readBody(req);
    try {
      body = JSON.parse(raw.toString('utf8') || '{}') as HighlightRequestBody;
    } catch {
      sendError(res, 400, 'request body must be JSON');
      return;
    }
    const remote = String(body.url ?? '').trim();
    let parsed: URL;
    try {
      parsed = new URL(remote);
    } catch {
      sendError(res, 400, 'url must be a public http(s) URI');
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      sendError(res, 400, 'url must be a public http(s) URI');
      return;
    }
    if (!isVideoPageHost(parsed.href)) {
      sendError(res, 400, 'highlight scan needs a supported video page URL (YouTube, Vimeo, Twitch, …)');
      return;
    }
    if (body.cookieMode !== undefined && !isYtDlpCookieMode(body.cookieMode)) {
      sendError(res, 400, 'cookieMode must be auto, none, firefox, or cookies-file');
      return;
    }
    const cookieMode = isYtDlpCookieMode(body.cookieMode) ? body.cookieMode : 'auto';
    let publicUrl: URL;
    try {
      publicUrl = await assertPublicHttpUrl(parsed.href);
    } catch (error) {
      if (error instanceof UnsafePublicUrlError) {
        sendError(res, 400, error.message);
        return;
      }
      throw error;
    }
    const controller = new AbortController();
    const closed = () => controller.abort();
    res.once('close', closed);
    try {
      const result = await scanVideoHighlights({
        url: publicUrl.href, cookieMode, signal: controller.signal,
        padBeforeSeconds: clampHighlightPad(body.padBeforeSeconds, HIGHLIGHT_DEFAULT_PAD_BEFORE_SECONDS),
        padAfterSeconds: clampHighlightPad(body.padAfterSeconds, HIGHLIGHT_DEFAULT_PAD_AFTER_SECONDS),
        maxResults: clampHighlightMaxResults(body.maxResults, HIGHLIGHT_DEFAULT_MAX_RESULTS),
      });
      sendJson(res, 200, result);
    } finally { res.removeListener('close', closed); }
  } catch (error) {
    if (res.destroyed) return;
    const message = scrubInternalPaths(error instanceof Error ? error.message : String(error));
    const code = error instanceof YtDlpHighlightError || error instanceof CoreError ? error.code : undefined;
    if (!res.headersSent) {
      if (error instanceof UploadTooLargeError) sendError(res, 413, message);
      else sendJson(res, 200, { ok: false, error: message, ...(code ? { code } : {}) });
    } else {
      res.end();
    }
  }
}
