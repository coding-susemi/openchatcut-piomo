import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sessions = new Map<string, ChildProcess | undefined>();

/** Only for core children, launched as process group leaders on POSIX. */
export function killCoreTree(child: ChildProcess) {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null || child.killed) return;
  if (process.platform === 'win32') {
    const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    if (spawnSync(exe, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 5000,
    }).status === 0) return;
  } else {
    try { process.kill(-pid, 'SIGKILL'); return; } catch { /* Fall back to the child handle. */ }
  }
  child.kill('SIGKILL');
}

// Run before media-process's single-PID shutdown hook: Windows needs a live
// parent to enumerate its descendants. Promise finalizers don't run on exit().
process.prependOnceListener('exit', () => {
  for (const [dir, child] of sessions) {
    try {
      if (child) killCoreTree(child);
    } catch (error) { console.error('[media-core] worker shutdown failed:', error); }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); }
    catch (error) { console.error('[media-core] exit cleanup failed:', error); }
  }
});

export function createCoreSession() {
  // Create and register without yielding: otherwise an exit during async
  // mkdtemp could leave a directory whose name the registry never received.
  const dir = mkdtempSync(join(tmpdir(), 'occ-core-session-'));
  sessions.set(dir, undefined);
  return {
    dir,
    attach(child: ChildProcess) {
      sessions.set(dir, child);
      child.once('close', () => sessions.set(dir, undefined));
    },
    async dispose() {
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
      sessions.delete(dir);
    },
  };
}
