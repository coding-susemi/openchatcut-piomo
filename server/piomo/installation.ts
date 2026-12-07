import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path';
import { piomoCommand } from './command.ts';

const VERSION_TIMEOUT_MS = 10_000;
const VERSION_OUTPUT_LIMIT = 16 * 1024;

export interface PiomoInstallation {
  readonly installed: boolean;
  readonly supported: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly error?: string;
}

function executableNames(name: string): string[] {
  if (process.platform !== 'win32' || /\.(?:exe|cmd|bat)$/i.test(name)) return [name];
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`];
}

function pathCandidates(name: string): string[] {
  const entries = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  return entries.flatMap((entry) => executableNames(name).map((file) => join(entry, file)));
}

function configuredCandidates(configuredPath: string | undefined): string[] {
  const configured = configuredPath?.trim();
  if (!configured) return [];
  if (isAbsolute(configured) || configured.includes(sep) || configured.includes('/')) {
    return [resolve(configured)];
  }
  return [...pathCandidates(configured), ...executableNames(configured)
    .map((name) => join(process.env.USERPROFILE ?? homedir(), '.local', 'bin', name))];
}

function commonCandidates(): string[] {
  const home = homedir();
  if (process.platform === 'win32') {
    return [
      process.env.USERPROFILE ? join(process.env.USERPROFILE, '.local', 'bin', 'senpi.cmd') : '',
      process.env.USERPROFILE ? join(process.env.USERPROFILE, '.bun', 'bin', 'senpi.exe') : '',
      process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'senpi.cmd') : '',
      process.env.USERPROFILE ? join(process.env.USERPROFILE, '.local', 'bin', 'omo.cmd') : '',
      process.env.USERPROFILE ? join(process.env.USERPROFILE, '.bun', 'bin', 'omo.exe') : '',
      process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'omo.cmd') : '',
    ].filter(Boolean);
  }
  return [
    join(home, '.local', 'bin', 'senpi'),
    join(home, '.bun', 'bin', 'senpi'),
    join(home, '.local', 'bin', 'omo'),
    join(home, '.bun', 'bin', 'omo'),
    '/usr/local/bin/senpi',
    '/usr/local/bin/omo',
    '/usr/bin/senpi',
    '/usr/bin/omo',
  ];
}

async function executable(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== 'win32') await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolvePiomoCli(configuredPath?: string): Promise<string | null> {
  const candidates = [
    ...configuredCandidates(configuredPath),
    ...pathCandidates('senpi'),
    ...pathCandidates('omo'),
    ...commonCandidates(),
  ];
  const unique = [...new Set(candidates)];
  const checks = await Promise.all(unique.map(async (candidate) => ({
    candidate,
    executable: await executable(candidate),
  })));
  return checks.find((check) => check.executable)?.candidate ?? null;
}

function cleanVersion(output: string): string | null {
  const line = output.split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && !/^(warn|warning|error):/i.test(entry));
  if (!line) return null;
  const match = line.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return (match?.[1] ?? line).slice(0, 120);
}

async function readVersion(path: string): Promise<{ version: string | null; error?: string }> {
  const command = piomoCommand(path, ['--version']);
  const { promise, resolve } = Promise.withResolvers<{ version: string | null; error?: string }>();
  execFile(command.executable, command.args, {
    encoding: 'utf8',
    timeout: VERSION_TIMEOUT_MS,
    maxBuffer: VERSION_OUTPUT_LIMIT,
    windowsHide: true,
    windowsVerbatimArguments: command.windowsVerbatimArguments,
  }, (error, stdout, stderr) => {
    if (error) {
      resolve({ version: null, error: 'PIOMO CLI did not answer --version.' });
      return;
    }
    resolve({ version: cleanVersion(`${stdout}\n${stderr}`) });
  });
  return promise;
}

export async function inspectPiomoInstallation(configuredPath?: string): Promise<PiomoInstallation> {
  const path = await resolvePiomoCli(configuredPath);
  if (!path) return { installed: false, supported: false, path: null, version: null };
  const probe = await readVersion(path);
  return {
    installed: true,
    supported: probe.version !== null,
    path,
    version: probe.version,
    ...(probe.error ? { error: probe.error } : {}),
  };
}
