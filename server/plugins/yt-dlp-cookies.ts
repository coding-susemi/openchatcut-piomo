import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  validateNetscapeCookies, YT_DLP_COOKIES_MAX_BYTES,
  type YtDlpCookieMode,
} from '../../shared/yt-dlp.ts';
import { scrubInternalPaths } from '../error-scrub.ts';
import { UploadTooLargeError } from '../r2.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { contentLengthOf, readBody, sendError, sendJson } from './upload-route-http.ts';
import type { YtDlpCookieAuth } from './yt-dlp-import.ts';

export const YT_COOKIES_FILENAME = 'yt-cookies.txt';

// The POST body is JSON, so a tab or newline in the jar costs two characters.
// Bound the envelope generously above the jar ceiling; the jar itself is capped
// again after decoding, so escaping can never smuggle extra bytes past it.
const COOKIES_BODY_MAX_BYTES = YT_DLP_COOKIES_MAX_BYTES * 3 + 64 * 1024;

export class YtCookiesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YtCookiesValidationError';
  }
}

export interface YtCookiesStatus {
  readonly ok: true;
  readonly hasCookiesFile: boolean;
  readonly hasFirefoxProfile: boolean;
  readonly updatedAt?: string;
  readonly lineCount?: number;
}

/** Directory-existence check only: a Firefox profile directory is proof that
 *  `--cookies-from-browser firefox` has somewhere to look. No cookie database
 *  is opened here. */
async function hasProfileDirectories(directory: string): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
  return Boolean(entries?.some((entry) => entry.isDirectory() && !entry.name.startsWith('.')));
}

async function firefoxProfileRoots(): Promise<string[]> {
  const home = homedir();
  if (process.platform === 'win32') {
    const roaming = process.env.APPDATA?.trim() || join(home, 'AppData', 'Roaming');
    const local = process.env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    const roots = [join(roaming, 'Mozilla', 'Firefox', 'Profiles')];
    const packages = await readdir(join(local, 'Packages'), { withFileTypes: true }).catch(() => []);
    for (const entry of packages) {
      if (entry.isDirectory() && entry.name.startsWith('Mozilla.Firefox_')) {
        roots.push(join(
          local, 'Packages', entry.name, 'LocalCache', 'Roaming', 'Mozilla', 'Firefox', 'Profiles',
        ));
      }
    }
    return roots;
  }
  if (process.platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'Firefox', 'Profiles')];
  }
  return [join(home, '.mozilla', 'firefox')];
}

export async function hasFirefoxProfileIn(roots: readonly string[]): Promise<boolean> {
  for (const root of roots) {
    if (await hasProfileDirectories(root)) return true;
  }
  return false;
}

export async function hasFirefoxProfile(): Promise<boolean> {
  return hasFirefoxProfileIn(await firefoxProfileRoots());
}

/** Profile-scoped jar path. Callers never send this to the client. */
export function ytCookiesPath(rootDir: string = runtimeProfile().rootDir): string {
  return join(rootDir, YT_COOKIES_FILENAME);
}

export async function readYtCookiesStatus(
  rootDir: string = runtimeProfile().rootDir,
): Promise<YtCookiesStatus> {
  const hasFirefox = await hasFirefoxProfile();
  const info = await stat(ytCookiesPath(rootDir)).catch(() => null);
  if (!info?.isFile()) return { ok: true, hasCookiesFile: false, hasFirefoxProfile: hasFirefox };
  if (info.size > YT_DLP_COOKIES_MAX_BYTES) {
    return { ok: true, hasCookiesFile: false, hasFirefoxProfile: hasFirefox };
  }
  const content = await readFile(ytCookiesPath(rootDir), 'utf8').catch(() => null);
  const validated = content === null ? null : validateNetscapeCookies(content);
  // A jar that no longer validates must read as absent: promising the dialog a
  // working login that the engine cannot use is worse than asking for a fresh export.
  if (!validated?.ok) {
    return {
      ok: true, hasCookiesFile: false, hasFirefoxProfile: hasFirefox,
      updatedAt: info.mtime.toISOString(),
    };
  }
  return {
    ok: true,
    hasCookiesFile: true,
    hasFirefoxProfile: hasFirefox,
    updatedAt: info.mtime.toISOString(),
    lineCount: validated.lineCount,
  };
}

export async function saveYtCookies(
  content: string,
  rootDir: string = runtimeProfile().rootDir,
): Promise<{ readonly ok: true; readonly lineCount: number }> {
  const validated = validateNetscapeCookies(content);
  if (!validated.ok) throw new YtCookiesValidationError(validated.error);
  await mkdir(rootDir, { recursive: true });
  const finalPath = join(rootDir, YT_COOKIES_FILENAME);
  const partPath = join(rootDir, `.${YT_COOKIES_FILENAME}.${randomUUID()}.part`);
  try {
    await writeFile(partPath, content, { encoding: 'utf8', mode: 0o600 });
    // rename is atomic on the same volume, so a crash leaves either the old
    // jar or the new one — never a half-written file yt-dlp might read.
    await rename(partPath, finalPath);
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return { ok: true, lineCount: validated.lineCount };
}

export async function deleteYtCookies(rootDir: string = runtimeProfile().rootDir): Promise<void> {
  await rm(ytCookiesPath(rootDir), { force: true });
}

/** Auth for one download. `error` is a client-safe sentence: it never names the
 *  jar location, only that nothing has been saved yet. */
export function resolveCookieAuth(
  mode: YtDlpCookieMode,
  rootDir: string = runtimeProfile().rootDir,
): YtDlpCookieAuth | { readonly error: string } {
  if (mode === 'firefox') return { cookiesFromBrowser: 'firefox' };
  if (mode === 'cookies-file') {
    const path = ytCookiesPath(rootDir);
    if (!existsSync(path)) {
      return { error: 'No cookies.txt is saved yet. Upload one in the URL import dialog, or switch to Firefox sign-in.' };
    }
    return { cookiesFile: path };
  }
  return {};
}

/** Auto fallback preference: a saved jar is explicit evidence and beats a
 *  directory that merely exists; Firefox is the fallback the owner approved. */
export async function autoCookieAuth(
  rootDir: string = runtimeProfile().rootDir,
): Promise<YtDlpCookieAuth | null> {
  const status = await readYtCookiesStatus(rootDir);
  if (status.hasCookiesFile) return { cookiesFile: ytCookiesPath(rootDir) };
  if (status.hasFirefoxProfile) return { cookiesFromBrowser: 'firefox' };
  return null;
}

function failureMessage(error: unknown): string {
  return scrubInternalPaths(error instanceof Error ? error.message : String(error));
}

/** GET status / POST content / DELETE definite. Auth is enforced by the route
 *  registration (read for GET, mutation for POST/DELETE). */
export async function handleYtDlpCookies(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    if (req.method === 'GET') {
      sendJson(res, 200, await readYtCookiesStatus());
      return;
    }
    if (req.method === 'DELETE') {
      await deleteYtCookies();
      sendJson(res, 200, { ok: true, hasCookiesFile: false });
      return;
    }
    if (req.method !== 'POST') {
      sendError(res, 405, 'method not allowed — use GET, POST or DELETE');
      return;
    }
    const declared = contentLengthOf(req);
    if (declared !== null && declared > COOKIES_BODY_MAX_BYTES) {
      req.resume();
      sendError(res, 413, 'cookies.txt is too large (max 512 KiB)');
      return;
    }
    const raw = await readBody(req, COOKIES_BODY_MAX_BYTES);
    let body: { content?: unknown };
    try {
      body = JSON.parse(raw.toString('utf8') || '{}') as { content?: unknown };
    } catch {
      sendError(res, 400, 'invalid JSON body');
      return;
    }
    if (typeof body.content !== 'string') {
      sendError(res, 400, 'content must be a cookies.txt string');
      return;
    }
    const saved = await saveYtCookies(body.content);
    sendJson(res, 200, { ok: true, hasCookiesFile: true, lineCount: saved.lineCount });
  } catch (error) {
    if (error instanceof YtCookiesValidationError) {
      sendError(res, 400, error.message);
      return;
    }
    if (error instanceof UploadTooLargeError) {
      sendError(res, 413, 'cookies.txt is too large (max 512 KiB)');
      return;
    }
    // No logger call: a filesystem message is scrubbed of the profile path and
    // cookie contents never enter this path in the first place.
    sendError(res, 500, failureMessage(error));
  }
}
