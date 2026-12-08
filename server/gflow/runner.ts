import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import type { GflowCliResult, GflowProcessRunner, GflowRunOptions } from './types.ts';

const TAIL_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const CLEANUP_TOOL_TIMEOUT_MS = 5_000;
const CLEANUP_DEADLINE_MS = 5_500;
const CLEANUP_CLOSE_GRACE_MS = 250;
const windows = process.platform === 'win32';

export function buildGflowChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Node de-duplicates Windows env keys case-insensitively when spawning.
  const env: NodeJS.ProcessEnv = windows
    ? Object.fromEntries(Object.entries(base).map(([key, val]) => [key.toUpperCase(), val]))
    : { ...base };
  const local = env.LOCALAPPDATA?.trim();
  const drive = env.HOMEDRIVE?.trim();
  const drivePath = env.HOMEPATH?.trim();
  const home = env.GFLOW_HOME_DIR?.trim()
    || (drive && drivePath ? drive + drivePath : undefined)
    || (local ? dirname(dirname(local)) : undefined)
    || env.USERPROFILE?.trim();

  if (home) {
    env.HOME = home;
    env.USERPROFILE = home;
    if (!local) env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  }
  env.GFLOW_CLI_TELEMETRY = '0';
  env.GFLOW_CLI_CONCURRENCY = '1';
  return env;
}

class OutputTail {
  private readonly buffer = Buffer.allocUnsafe(TAIL_BYTES);
  private end = 0;
  private size = 0;

  append(input: Buffer): void {
    const chunk = input.subarray(Math.max(0, input.length - TAIL_BYTES));
    const first = Math.min(chunk.length, TAIL_BYTES - this.end);
    chunk.copy(this.buffer, this.end, 0, first);
    chunk.copy(this.buffer, 0, first);
    this.end = (this.end + chunk.length) % TAIL_BYTES;
    this.size = Math.min(TAIL_BYTES, this.size + chunk.length);
  }

  text(): string {
    if (this.size < TAIL_BYTES) return this.buffer.toString('utf8', 0, this.size);
    const bytes = this.end === 0 ? this.buffer
      : Buffer.concat([this.buffer.subarray(this.end), this.buffer.subarray(0, this.end)]);
    return bytes.toString('utf8');
  }
}

interface CleanupAttempt {
  readonly tool: 'taskkill' | 'powershell' | 'child.kill' | 'deadline' | 'close';
  readonly error?: Error;
}

interface CleanupResult {
  readonly ok: boolean;
  readonly attempts: readonly CleanupAttempt[];
}

interface Cancellation {
  readonly reason: unknown;
  readonly attempts: CleanupAttempt[];
  ok?: boolean;
}

export class GflowCleanupError extends Error {
  readonly code = 'cleanup_failed';
  readonly cleanup: CleanupResult;

  constructor(cleanup: CleanupResult, reason: unknown) {
    const failures = cleanup.attempts.flatMap(({ tool, error }) => error ? [`${tool}: ${error.message}`] : []);
    super(`gflow cleanup failed: ${failures.join('; ')}`, { cause: reason });
    this.name = 'GflowCleanupError';
    this.cleanup = cleanup;
  }
}

class GflowQuarantineError extends Error {
  readonly code = 'cleanup_failed';

  constructor(cause: GflowCleanupError) {
    super('gflow runner quarantined: a descendant may still be alive; restart the process before running gflow again.', { cause });
    this.name = 'GflowQuarantineError';
  }
}

// All handles share one lane; creating another runner must not bypass the active run or quarantine.
let slot: Promise<unknown> = Promise.resolve();
let quarantine: GflowQuarantineError | undefined;

function runCleanupTool(
  tool: 'taskkill' | 'powershell', file: string, argv: string[], attempts: CleanupAttempt[], signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, argv, {
      shell: false, windowsHide: true, timeout: CLEANUP_TOOL_TIMEOUT_MS, maxBuffer: 16 * 1024, signal,
    }, (error, stdout, stderr) => {
      const detail = (stderr || (error ? stdout : '')).trim();
      if (error && detail && !error.message.includes(detail)) error.message += `: ${detail}`;
      attempts.push(error ? { tool, error } : { tool });
      resolve(!error);
    });
  });
}

function killWindowsDescendants(
  pid: number, startedAt: number, exitedAt: number | undefined, attempts: CleanupAttempt[], signal: AbortSignal,
): Promise<boolean> {
  const powerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // A departed process is absent from CIM, but live children still carry its ParentProcessId.
  // Bound the root's lifetime and recheck each target's creation time before issuing a kill.
  const script = `
    $ErrorActionPreference = 'Stop'
    $failures = [Collections.Generic.List[string]]::new()
    $from = [DateTimeOffset]::FromUnixTimeMilliseconds(${startedAt}).UtcDateTime
    $until = ${exitedAt === undefined ? '[DateTime]::MaxValue' : `[DateTimeOffset]::FromUnixTimeMilliseconds(${exitedAt}).UtcDateTime`}
    $byParent = @{}
    foreach ($entry in Get-CimInstance Win32_Process -Property ParentProcessId,ProcessId,CreationDate) {
      if ($null -eq $entry.CreationDate) { continue }
      $key = [int]$entry.ParentProcessId
      if (!$byParent.ContainsKey($key)) { $byParent[$key] = [Collections.Generic.List[object]]::new() }
      $byParent[$key].Add($entry)
    }
    function Stop-Descendants([int]$parent, [datetime]$born, [datetime]$died) {
      foreach ($entry in $byParent[$parent]) {
        $created = $entry.CreationDate.ToUniversalTime()
        if ($entry.ProcessId -eq $parent -or $created -lt $born -or $created -gt $died) { continue }
        Stop-Descendants $entry.ProcessId $created ([DateTime]::MaxValue)
        $target = Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
        if ($null -eq $target) { continue }
        try {
          if ([Math]::Abs(($target.StartTime.ToUniversalTime() - $created).TotalMilliseconds) -lt 1) {
            $target.Kill()
            if (!$target.WaitForExit(1000)) { throw "Process $($entry.ProcessId) did not exit" }
          } else { throw "Process identity could not be confirmed" }
        } catch { if (!$target.HasExited) { $failures.Add("PID $($entry.ProcessId): $_") } }
        finally { $target.Dispose() }
      }
    }
    Stop-Descendants ${pid} $from $until
    if ($failures.Count) { throw ($failures -join '; ') }
  `;
  return runCleanupTool('powershell', powerShell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], attempts, signal);
}

async function killTree(
  child: ChildProcess, startedAt: number, exitedAt: number | undefined, attempts: CleanupAttempt[], signal: AbortSignal,
): Promise<boolean> {
  let descendantsStopped = true;
  if (windows && child.pid !== undefined) {
    if (exitedAt === undefined) {
      const root = process.env.SystemRoot;
      const taskkill = root ? join(root, 'System32', 'taskkill.exe') : 'taskkill';
      if (await runCleanupTool('taskkill', taskkill, ['/pid', String(child.pid), '/T', '/F'], attempts, signal)) return true;
      if (signal.aborted) return false;
    }
    descendantsStopped = await killWindowsDescendants(child.pid, startedAt, exitedAt, attempts, signal);
  }
  if (signal.aborted) return false;
  if (exitedAt === undefined && child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
    try {
      if (!child.kill()) throw new Error('Could not signal the root process.');
      attempts.push({ tool: 'child.kill' });
    } catch (error) {
      attempts.push({ tool: 'child.kill', error: error instanceof Error ? error : new Error(String(error)) });
      return false;
    }
  }
  return descendantsStopped;
}

function runChild(
  executable: string, argv: string[], env: NodeJS.ProcessEnv, signal: AbortSignal | undefined, timeoutMs: number,
): Promise<GflowCliResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(executable, argv, {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env,
    });
    const stdout = new OutputTail();
    const stderr = new OutputTail();
    let spawnError: Error | undefined;
    let exitedAt: number | undefined;
    let settled = false;
    let closed = false;
    let cancellation: Cancellation | undefined;
    let hardDeadline: ReturnType<typeof setTimeout> | undefined;
    let closeGrace: ReturnType<typeof setTimeout> | undefined;
    child.once('exit', () => { exitedAt = Date.now(); });
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardDeadline);
      clearTimeout(closeGrace);
      signal?.removeEventListener('abort', abort);
    };
    const finishCancelled = (state: Cancellation, ok: boolean) => {
      finish();
      const result = { ok, attempts: [...state.attempts] };
      if (!ok) {
        const error = new GflowCleanupError(result, state.reason);
        quarantine ??= new GflowQuarantineError(error);
        reject(error);
      } else if (state.attempts.some((attempt) => attempt.error)) {
        // A fallback succeeded. Preserve the cancellation category and expose the failed attempt.
        const reason = state.reason;
        reject(Object.assign(new Error(reason instanceof Error ? reason.message : String(reason), { cause: reason }), {
          name: reason instanceof Error ? reason.name : 'AbortError', cleanup: result,
        }));
      } else reject(state.reason);
    };
    const stop = (reason: unknown) => {
      if (settled || cancellation || spawnError) return;
      const state: Cancellation = { reason, attempts: [] };
      cancellation = state;
      const cleanup = new AbortController();
      const quarantineOnDeadline = (tool: 'deadline' | 'close', message: string) => {
        state.attempts.push({ tool, error: new Error(message) });
        cleanup.abort();
        // Set quarantine before settling queued calls. Destroying the pipes cannot prove the tree died.
        finishCancelled(state, false);
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      };
      hardDeadline = setTimeout(() => quarantineOnDeadline('deadline', 'Process cleanup exceeded its hard deadline.'), CLEANUP_DEADLINE_MS);
      const onCleanup = (ok: boolean) => {
        if (settled) return;
        state.ok = ok;
        if (closed) finishCancelled(state, ok);
        else closeGrace = setTimeout(() => quarantineOnDeadline('close', 'Child did not close after cleanup.'), CLEANUP_CLOSE_GRACE_MS);
      };
      void killTree(child, startedAt, exitedAt, state.attempts, cleanup.signal).then(onCleanup, (error: unknown) => {
        state.attempts.push({ tool: 'child.kill', error: error instanceof Error ? error : new Error(String(error)) });
        onCleanup(false);
      });
    };
    const abort = () => stop(signal?.reason);
    const timer = setTimeout(() => stop(
      new DOMException(`gflow timed out after ${timeoutMs} ms.`, 'TimeoutError'),
    ), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdout.append(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.append(chunk));
    child.on('error', (error) => {
      if (cancellation) cancellation.attempts.push({ tool: 'child.kill', error });
      else spawnError = error;
    });
    child.once('close', (code) => {
      if (settled) return;
      closed = true;
      if (cancellation) {
        if (cancellation.ok !== undefined) finishCancelled(cancellation, cancellation.ok);
        return;
      }
      finish();
      if (spawnError) reject(spawnError);
      else resolve({ code, stdout: stdout.text(), stderr: stderr.text() });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export function createGflowProcessRunner(
  executable: string,
  defaults: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): GflowProcessRunner {
  return {
    async run(argv: readonly string[], options: GflowRunOptions = {}): Promise<GflowCliResult> {
      if (quarantine) throw quarantine;
      const args = [...argv];
      if (executable.includes('\0') || args.some((arg) => arg.includes('\0'))) {
        throw new TypeError('gflow executable and arguments must not contain NUL bytes.');
      }
      const { signal } = options;
      signal?.throwIfAborted();
      const timeoutMs = options.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
        throw new RangeError('gflow timeoutMs must be an integer from 1 to 2147483647.');
      }
      const result = slot.then(() => {
        if (quarantine) throw quarantine;
        signal?.throwIfAborted();
        return runChild(executable, args, buildGflowChildEnv(defaults.env), signal, timeoutMs);
      });
      // Pending calls settle after a cleanup failure, but the quarantined lane cannot spawn again.
      slot = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
