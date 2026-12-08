import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ytDlpBin } from '../media-binaries.ts';
import { runtimeProfile } from '../runtime-profile.ts';

const COPY_RECORD = 'yt-dlp-copy.json';
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

export interface YtDlpProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface YtDlpUpdateResult {
  readonly ok: boolean;
  readonly version: string | null;
  readonly message: string;
}

interface CopyRecord {
  baseVersion: string;
  bundledSha256: string | null;
  copiedAt: string;
  updatedAt?: string;
  updatedVersion?: string;
}

/** yt-dlp's YouTube extractor needs a real Node executable for the n-challenge
 *  (`--js-runtimes node:<path>`). Inside packaged Electron `process.execPath` is
 *  the app binary, not Node, so fall back to PATH and the standard installer
 *  location before giving the flag up. */
export function resolveNodeRuntime(): string | null {
  if (!process.versions.electron && existsSync(process.execPath)) return process.execPath;
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => join(directory, executable));
  if (process.platform === 'win32') {
    candidates.push(join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'));
    candidates.push(join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function ytDlpProcessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const home = env.USERPROFILE || env.HOME || homedir();
  env.HOME ||= home;
  env.USERPROFILE ||= home;
  if (process.platform === 'win32') {
    env.APPDATA ||= join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA ||= join(home, 'AppData', 'Local');
  }
  return env;
}

function killTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const { error, status } = spawnSync(
      'taskkill',
      ['/pid', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' },
    );
    if (!error && status === 0) return;
  }
  child.kill();
}

export function runYtDlp(
  executable: string,
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<YtDlpProcessResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error('yt-dlp aborted'));
      return;
    }
    const child = spawn(executable, [...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: ytDlpProcessEnv(),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, result?: YtDlpProcessResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(result!);
    };
    const onAbort = () => {
      killTree(child);
      finish(options.signal?.reason instanceof Error ? options.signal.reason : new Error('yt-dlp aborted'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString('utf8')).slice(-64_000);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-64_000);
    });
    child.once('error', (error) => finish(error));
    timer = setTimeout(() => {
      killTree(child);
      finish(new Error(`yt-dlp timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`));
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.once('close', (code) => finish(null, { code, stdout, stderr }));
  });
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function sha256OfFile(path: string): Promise<string | null> {
  try {
    const { createHash } = await import('node:crypto');
    return createHash('sha256').update(await readFile(path)).digest('hex');
  } catch {
    return null;
  }
}

async function bundledVersion(bundled: string): Promise<string | null> {
  const record = await readJson<{ version?: unknown }>(`${bundled}.provenance.json`);
  return typeof record?.version === 'string' ? record.version : null;
}

function explicitOverride(): string | null {
  const app = process.env.OPENCHATCUT_YTDLP?.trim();
  if (app) return app;
  const generic = process.env.YTDLP_PATH?.trim();
  return generic || null;
}

// -U needs a writable file, so packaged builds run a user-data copy of the binary.
export async function resolveYtDlpExecutable(): Promise<string> {
  const override = explicitOverride();
  if (override) return override;
  const bundled = ytDlpBin();
  if (!existsSync(bundled)) return bundled;
  const directory = join(runtimeProfile().rootDir, 'bin', 'yt-dlp');
  const copied = join(directory, bundled.split(/[\\/]/).pop()!);
  const recordPath = join(directory, COPY_RECORD);
  const version = await bundledVersion(bundled);
  const bundledSha256 = await sha256OfFile(bundled);
  const record = await readJson<CopyRecord>(recordPath);
  const copiedInfo = await stat(copied).catch(() => null);
  const bundledInfo = await stat(bundled).catch(() => null);
  const truncatedCopy = record?.updatedVersion == null && copiedInfo && bundledInfo
    && copiedInfo.size !== bundledInfo.size;
  const stale = !copiedInfo
    || (version !== null && record?.baseVersion !== version)
    || (record?.bundledSha256 != null && bundledSha256 != null && record.bundledSha256 !== bundledSha256)
    || Boolean(truncatedCopy);
  if (!stale) return copied;
  await mkdir(directory, { recursive: true });
  await copyFile(bundled, copied);
  await writeFile(recordPath, `${JSON.stringify({
    baseVersion: version ?? 'unknown',
    bundledSha256,
    copiedAt: new Date().toISOString(),
  } satisfies CopyRecord, null, 2)}\n`);
  return copied;
}

export async function ytDlpVersion(executable?: string): Promise<string | null> {
  const path = executable ?? await resolveYtDlpExecutable();
  try {
    const result = await runYtDlp(path, ['--version'], { timeoutMs: 30_000 });
    if (result.code !== 0) return null;
    const value = result.stdout.trim().split(/\r?\n/)[0] ?? '';
    return value || null;
  } catch {
    return null;
  }
}

export async function updateYtDlp(): Promise<YtDlpUpdateResult> {
  if (explicitOverride()) {
    return { ok: false, version: await ytDlpVersion(), message: 'yt-dlp is supplied by OPENCHATCUT_YTDLP / YTDLP_PATH and is not updated by the app' };
  }
  const executable = await resolveYtDlpExecutable();
  if (!existsSync(executable)) {
    return { ok: false, version: null, message: 'yt-dlp is not installed; run npm run sync:yt-dlp in development or reinstall the app' };
  }
  let result: YtDlpProcessResult;
  try {
    result = await runYtDlp(executable, ['-U'], { timeoutMs: DEFAULT_TIMEOUT_MS });
  } catch (error) {
    return { ok: false, version: await ytDlpVersion(executable), message: error instanceof Error ? error.message : String(error) };
  }
  const output = `${result.stdout}\n${result.stderr}`.trim();
  const version = await ytDlpVersion(executable);
  if (result.code !== 0) {
    return { ok: false, version, message: output || `yt-dlp -U exited ${result.code}` };
  }
  const recordPath = join(runtimeProfile().rootDir, 'bin', 'yt-dlp', COPY_RECORD);
  const record = await readJson<CopyRecord>(recordPath);
  if (record) {
    await writeFile(recordPath, `${JSON.stringify({
      ...record,
      updatedAt: new Date().toISOString(),
      updatedVersion: version ?? undefined,
    } satisfies CopyRecord, null, 2)}\n`);
  }
  return { ok: true, version, message: output || `yt-dlp updated${version ? ` to ${version}` : ''}` };
}

export async function ytDlpBinaryInfo(): Promise<{ path: string; exists: boolean; bytes: number | null; version: string | null }> {
  const path = await resolveYtDlpExecutable();
  let bytes: number | null = null;
  try {
    bytes = (await stat(path)).size;
  } catch {
    bytes = null;
  }
  return { path, exists: bytes !== null, bytes, version: bytes !== null ? await ytDlpVersion(path) : null };
}
