import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, extname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildGflowChildEnv } from './runner.ts';
import type { GflowInstallationInfo } from './types.ts';

const windows = process.platform === 'win32';
const execFileAsync = promisify(execFile);
const SEMVER = /(?<![\w.-])v?(\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)(?![\w.+-])/i;

export class GflowInstallationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GflowInstallationError';
  }
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (!windows) await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveGflowExecutable(
  configuredPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const configured = (configuredPath ?? env.GFLOW_BIN_PATH)?.trim();
  if (configured) {
    if (configured.includes('\0')) {
      throw new GflowInstallationError('GFLOW_BIN_PATH must not contain a NUL byte.');
    }
    if (windows && extname(configured).toLowerCase() !== '.exe') {
      throw new GflowInstallationError('GFLOW_BIN_PATH must point to a .exe on Windows; scripts are not supported.');
    }
    const path = resolve(configured);
    if (!(await isExecutableFile(path))) {
      throw new GflowInstallationError('GFLOW_BIN_PATH must point to an existing executable file.');
    }
    return path;
  }

  const name = windows ? 'gflow.exe' : 'gflow';
  const entries = (env.PATH ?? env.Path ?? '').split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const candidates = entries.map((entry) => resolve(entry, name));
  // uv installs launchers in its configured bin directory or the user executable directory.
  const dataHome = env.XDG_DATA_HOME?.trim();
  for (const bin of [env.UV_TOOL_BIN_DIR?.trim(), env.XDG_BIN_HOME?.trim(), dataHome && resolve(dataHome, '..', 'bin')]) {
    if (bin) candidates.push(resolve(bin, name));
  }
  for (const home of [env.GFLOW_HOME_DIR?.trim(), (windows ? env.USERPROFILE : env.HOME)?.trim()]) {
    if (home) candidates.push(resolve(home, '.local', 'bin', name));
  }
  for (const path of new Set(candidates)) {
    if (await isExecutableFile(path)) return path;
  }
  return null;
}

export async function inspectGflowInstallation(
  configuredPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GflowInstallationInfo> {
  const missing = { installed: false, supported: false, path: null, version: null } as const;
  let path: string | null;
  try {
    path = await resolveGflowExecutable(configuredPath, env);
  } catch (error) {
    if (!(error instanceof GflowInstallationError)) throw error;
    return { ...missing, error: error.message };
  }
  if (!path) return missing;

  const unsupported = { installed: true, supported: false, path, version: null } as const;
  try {
    const { stdout, stderr } = await execFileAsync(path, ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
      shell: false,
      env: buildGflowChildEnv(env),
    });
    const version = `${stdout}\n${stderr}`.match(SEMVER)?.[1];
    if (!version) return { ...unsupported, error: 'gflow --version did not report a semantic version.' };
    return { installed: true, supported: true, path, version };
  } catch {
    return { ...unsupported, error: 'gflow CLI did not answer --version successfully.' };
  }
}
