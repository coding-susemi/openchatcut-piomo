import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { GflowInstallationError, inspectGflowInstallation, resolveGflowExecutable } from './installation.ts';
import { buildGflowChildEnv, createGflowProcessRunner, GflowCleanupError } from './runner.ts';

const isWindows = process.platform === 'win32';
const node = process.execPath;
const js = (code: string, ...argv: string[]) => ['-e', code, '--', ...argv];
const noOp = js('process.stdout.write("ok")');

function readyFile(path: string, signal: AbortSignal): Promise<void> {
  return new Promise((done, reject) => {
    const check = () => {
      if (existsSync(path)) {
        watcher.close();
        done();
      }
    };
    const watcher = watch(dirname(path), { signal }, check);
    watcher.on('error', reject);
    watcher.on('close', () => {
      if (signal.aborted) reject(signal.reason);
    });
    check();
  });
}

async function verifyInstallation(root: string) {
  const exeName = isWindows ? 'gflow.exe' : 'gflow';
  const emptyEnv = { GFLOW_BIN_PATH: '  ', PATH: '', USERPROFILE: '', HOME: '' };
  assert.deepEqual(await inspectGflowInstallation(undefined, emptyEnv), {
    installed: false, supported: false, path: null, version: null,
  });
  const pathDir = join(root, 'path bin');
  const profile = join(root, 'user profile');
  const profileBin = join(profile, '.local', 'bin');
  for (const dir of [pathDir, profileBin]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, exeName), '', { mode: 0o755 });
  }
  // Probe only node; these placeholder files test discovery without executing gflow.
  const discoveryEnv = {
    PATH: `${join(root, 'missing')}${delimiter}"${pathDir}"`, USERPROFILE: profile, HOME: profile,
  };
  assert.equal(await resolveGflowExecutable(undefined, discoveryEnv), join(pathDir, exeName));
  assert.equal(await resolveGflowExecutable(undefined, { ...discoveryEnv, PATH: '' }), join(profileBin, exeName));
  const isolatedProfile = join(root, 'isolated profile');
  await mkdir(isolatedProfile);
  const hostExecutable = join(profileBin, exeName);
  const homeOverrideEnv = {
    PATH: '', USERPROFILE: isolatedProfile, HOME: isolatedProfile, GFLOW_HOME_DIR: ` ${profile} `,
  };
  assert.equal(buildGflowChildEnv(homeOverrideEnv).HOME, profile);
  assert.equal(await resolveGflowExecutable(hostExecutable, discoveryEnv), hostExecutable);
  assert.equal(await resolveGflowExecutable(undefined, { ...homeOverrideEnv, PATH: pathDir }), join(pathDir, exeName));
  assert.equal(await resolveGflowExecutable(undefined, { ...homeOverrideEnv, GFLOW_HOME_DIR: isolatedProfile }), null);
  assert.equal(await resolveGflowExecutable(undefined, homeOverrideEnv), hostExecutable,
    'GFLOW_HOME_DIR should expose the host installation even when the process profile is isolated');
  for (const env of [
    { UV_TOOL_BIN_DIR: profileBin },
    { XDG_BIN_HOME: profileBin },
    { XDG_DATA_HOME: join(profile, '.local', 'share') },
  ]) {
    assert.equal(await resolveGflowExecutable(undefined, { ...homeOverrideEnv, GFLOW_HOME_DIR: '', ...env }), hostExecutable);
  }
  for (const input of [`bad\0${exeName}`, join(root, 'missing', exeName)]) {
    await assert.rejects(resolveGflowExecutable(input), GflowInstallationError);
    const info = await inspectGflowInstallation(input);
    assert.equal(info.installed, false);
    assert.match(info.error ?? '', /GFLOW_BIN_PATH/);
  }
  if (isWindows) {
    for (const ext of ['cmd', 'bat', 'ps1', 'com']) {
      await assert.rejects(resolveGflowExecutable(`gflow.${ext}`), /GFLOW_BIN_PATH.*\.exe/);
    }
    const directory = join(root, 'directory.exe');
    await mkdir(directory);
    await assert.rejects(resolveGflowExecutable(directory), /existing executable file/);
  }
  assert.deepEqual(await inspectGflowInstallation(node), {
    installed: true, supported: true, path: node, version: process.version.slice(1),
  });
  console.log('installation: explicit and PATH precedence, uv and profile fallbacks, missing and malformed overrides, and Node version verified');
}

async function verifyEnvAndArgv(root: string) {
  const original = { ...process.env };
  const home = join(root, 'host home');
  const isolated = { ...original, HOME: join(root, 'isolated'), USERPROFILE: home,
    GFLOW_HOME_DIR: '', HOMEDRIVE: '', HOMEPATH: '', LOCALAPPDATA: '',
    GFLOW_CLI_TELEMETRY: '1', GFLOW_CLI_CONCURRENCY: '8',
  };
  const localAppData = join(home, 'AppData', 'Local');
  const keys = ['PATH', 'APPDATA', 'SYSTEMROOT', 'PATHEXT', 'TEMP', 'TMP'];
  const originalWindowsValues = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const runner = createGflowProcessRunner(node, { env: isolated });
  const literal = ['--no-max-credits sunset over Seoul', '& echo "not a shell"', ''];
  const result = await runner.run(js(
    'console.log(JSON.stringify({ argv: process.argv.slice(1), env: Object.fromEntries('
    + '["HOME", "USERPROFILE", "LOCALAPPDATA", "GFLOW_CLI_TELEMETRY", "GFLOW_CLI_CONCURRENCY",'
    + '"PATH", "APPDATA", "SYSTEMROOT", "PATHEXT", "TEMP", "TMP"].map(k => [k, process.env[k]])) }))',
    ...literal,
  ));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify({
    argv: literal,
    env: { ...originalWindowsValues, HOME: home, USERPROFILE: home, LOCALAPPDATA: localAppData,
      GFLOW_CLI_TELEMETRY: '0', GFLOW_CLI_CONCURRENCY: '1',
    },
  })));
  assert.deepEqual({ ...process.env }, original, 'parent env changed');
  assert.equal(isolated.HOME, join(root, 'isolated'), 'provided env changed');
  assert.equal(isolated.LOCALAPPDATA, '', 'provided env changed');

  const hint = join(root, 'configured home');
  const derived = join(root, 'derived home', 'AppData', 'Local');
  const driveHome = isWindows ? 'D:\\Host' : '/Host';
  const withLocal = { ...isolated, LOCALAPPDATA: derived };
  const withDrive = { ...withLocal, HOMEDRIVE: isWindows ? 'D:' : '/', HOMEPATH: isWindows ? '\\Host' : 'Host' };
  assert.equal(buildGflowChildEnv({ ...withDrive, GFLOW_HOME_DIR: hint }).HOME, hint);
  assert.equal(buildGflowChildEnv(withDrive).HOME, driveHome);
  assert.equal(buildGflowChildEnv(withLocal).HOME, dirname(dirname(derived)));
  assert.equal(buildGflowChildEnv(withDrive).LOCALAPPDATA, derived, 'preserve explicit LOCALAPPDATA');
  await assert.rejects(runner.run(js('', 'bad\0argument')), /NUL/);
  await assert.rejects(createGflowProcessRunner(`${node}\0`).run(noOp), /NUL/);
  console.log('process boundary: literal argv, isolated host home, env values, and NUL rejection verified');
}

async function verifyTail() {
  const result = await createGflowProcessRunner(node).run(js(`
    process.stdout.write("omit" + "x".repeat(1024 * 1024) + "stdout-tail");
    process.stderr.write("omit" + "y".repeat(1024 * 1024) + "stderr-tail");
  `));
  assert.equal(result.code, 0);
  for (const [name, output] of [['stdout', result.stdout], ['stderr', result.stderr]]) {
    assert.equal(Buffer.byteLength(output), 1024 * 1024, name);
    assert.ok(output.endsWith(`${name}-tail`), name);
    assert.ok(!output.startsWith('omit'), name);
  }
  console.log('output: actual stdout and stderr retain only their final 1 MiB');
}

async function verifyOrphanCancellation(
  root: string, mode: 'abort' | 'timeout' | 'missing-tool', rootExit: Promise<number>, events: string[],
) {
  const missingTool = mode === 'missing-tool';
  const ready = join(root, `orphan-${mode}-pid`);
  const marker = join(root, `orphan-${mode}-survived`);
  const controller = new AbortController();
  const runner = createGflowProcessRunner(node);
  const descendantCode = `
    setTimeout(() => {
      require("node:fs").writeFileSync(process.argv[1], "survived");
      process.stdout.write("survived");
    }, ${missingTool ? 1600 : 8000});
  `;
  const active = runner.run(js(`
    const { spawn } = require("node:child_process");
    const descendant = spawn(process.execPath, ${JSON.stringify(js(descendantCode, marker))}, {
      detached: true, stdio: ["ignore", "inherit", "ignore"], windowsHide: true,
    });
    descendant.once("spawn", () => {
      require("node:fs").writeFileSync(process.argv[1], String(descendant.pid));
      descendant.unref();
    });
  `, ready), { signal: controller.signal, timeoutMs: mode === 'timeout' ? 2500 : 10_000 });
  let cleanupError: unknown;
  const cancelled = missingTool
    ? assert.rejects(active, (error: unknown) => { cleanupError = error; return true; })
    : assert.rejects(active, { name: mode === 'abort' ? 'AbortError' : 'TimeoutError' });
  const next = runner.run(noOp);
  const peerQueued = missingTool ? createGflowProcessRunner(node).run(noOp) : undefined;
  const outcomes = Promise.allSettled(peerQueued ? [next, peerQueued] : [next]);
  const deadline = AbortSignal.timeout(6500);
  const expired = new Promise<never>((_, reject) => deadline.addEventListener('abort', () => {
    reject(new Error(`${mode}: FIFO did not release before the detached descendant's watchdog`));
  }, { once: true }));
  let pid: number | undefined;
  try {
    const exitedPid = await Promise.race([rootExit, expired]);
    assert.throws(() => process.kill(exitedPid, 0), { code: 'ESRCH' }, 'root must already be gone');
    pid = Number(await readFile(ready, 'utf8'));
    assert.ok(pid > 0);
    process.kill(pid, 0);
    assert.deepEqual(events, ['spawn'], 'descendant must still be holding stdout after root exit');
    const since = performance.now();
    if (mode !== 'timeout') controller.abort();
    const queueDeadline = missingTool ? AbortSignal.timeout(1250) : deadline;
    const queueExpired = new Promise<never>((_, reject) => queueDeadline.addEventListener('abort', () => {
      reject(new Error(`${mode}: queued call did not settle before the deadline`));
    }, { once: true }));
    const [, queued] = await Promise.race([Promise.all([cancelled, outcomes]), queueExpired]);
    if (missingTool) {
      assert.ok(cleanupError instanceof GflowCleanupError);
      const error = cleanupError;
      assert.equal(error.code, 'cleanup_failed');
      assert.equal(error.cleanup?.ok, false);
      assert.equal((error.cause as Error).name, 'AbortError');
      const attempt = error.cleanup.attempts.find(({ tool }) => tool === 'powershell');
      const toolError = attempt?.error as NodeJS.ErrnoException | undefined;
      assert.equal(toolError?.code, 'ENOENT');
      assert.ok(error.cleanup.attempts.some(({ tool }) => tool === 'close'));
      const quarantine = (rejection: unknown) => {
        assert.ok(rejection instanceof Error);
        assert.equal(rejection.name, 'GflowQuarantineError');
        assert.equal((rejection as NodeJS.ErrnoException).code, 'cleanup_failed');
        assert.equal(rejection.cause, error);
        return true;
      };
      for (const result of queued) {
        assert.equal(result.status, 'rejected', 'queued call ran despite quarantine');
        if (result.status === 'rejected') quarantine(result.reason);
      }
      await Promise.race([Promise.all([
        assert.rejects(runner.run(noOp), quarantine),
        assert.rejects(createGflowProcessRunner(node).run(noOp), quarantine),
      ]), queueExpired]);
      assert.deepEqual(events.filter((event) => event === 'spawn'), ['spawn'], 'a second PID was spawned');
      process.kill(pid, 0); // Failed cleanup must not be mistaken for successful process termination.
      const rejection = queued[0];
      if (rejection.status !== 'rejected') throw new Error('Expected quarantine rejection');
      console.log(`lifecycle: cleanup_failed, cause AbortError, powershell ${toolError.code}: ${error.message}`);
      console.log(`lifecycle: ${rejection.reason}; queued and later calls rejected in ${Math.round(performance.now() - since)}ms; no second PID spawned while orphan ${pid} remained alive`);
      return;
    }
    assert.deepEqual(queued, [{ status: 'fulfilled', value: { code: 0, stdout: 'ok', stderr: '' } }]);
    assert.equal(existsSync(marker), false, 'orphan wrote the survival marker');
    assert.deepEqual(events.splice(0), ['spawn', 'close', 'spawn', 'close']);
    assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' }, 'orphan survived');
    console.log(`lifecycle: ${mode} after root exit killed PID ${pid}; FIFO advanced in ${Math.round(performance.now() - since)}ms with no marker`);
  } finally {
    if (pid) {
      try { process.kill(pid); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.error('Fixture cleanup failed:', error);
      }
    }
    controller.abort();
    await Promise.allSettled([cancelled, outcomes]);
  }
}

async function verifyLifecycle(root: string) {
  const events: string[] = [];
  const pids: number[] = [];
  let observeExit: ((pid: number) => void) | undefined;
  const spawn = childProcess.spawn;
  // Observe the real subprocesses without replacing their behavior or guessing at scheduler timing.
  Object.assign(childProcess, { spawn: (...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    if (child.spawnfile === node) {
      events.push('spawn');
      if (child.pid !== undefined) pids.push(child.pid);
      child.prependOnceListener('close', () => { events.push('close'); });
      const onExit = observeExit;
      observeExit = undefined;
      if (onExit) child.once('exit', () => onExit(child.pid!));
    }
    return child;
  } });
  syncBuiltinESMExports();
  const runner = createGflowProcessRunner(node, { timeoutMs: 10_000 });
  try {
    const first = runner.run(js('process.stdout.write("first")'));
    const second = createGflowProcessRunner(node).run(js('process.stdout.write("second")'));
    assert.deepEqual((await Promise.all([first, second])).map((r) => r.stdout), ['first', 'second']);
    assert.deepEqual(events.splice(0), ['spawn', 'close', 'spawn', 'close']);

    pids.length = 0;
    const ready = join(root, 'child-ready');
    const running = new AbortController();
    const blocked = runner.run(js(`
      const { renameSync, writeFileSync } = require("node:fs");
      const { spawn } = require("node:child_process");
      const descendant = process.platform === "win32"
        ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"])
        : undefined;
      const publish = () => {
        writeFileSync(process.argv[1] + ".tmp", String(descendant?.pid ?? process.pid));
        renameSync(process.argv[1] + ".tmp", process.argv[1]);
      };
      if (descendant) descendant.on("spawn", publish);
      else publish();
      setTimeout(() => {}, 10000);
    `, ready), { signal: running.signal });
    const rejected = assert.rejects(blocked, { name: 'AbortError' });
    const queuedCancellation = new AbortController();
    const skipped = assert.rejects(runner.run(js('throw Error("must not spawn")'),
      { signal: queuedCancellation.signal }), { name: 'AbortError' });
    queuedCancellation.abort();
    const afterAbort = runner.run(noOp);
    const stopWatch = new AbortController();
    let killedPid: number;
    try {
      const deadline = AbortSignal.any([stopWatch.signal, AbortSignal.timeout(10_000)]);
      await Promise.race([readyFile(ready, deadline), rejected.then(() => {
        throw Error('Active child closed before publishing readiness');
      })]);
      killedPid = Number(await readFile(ready, 'utf8'));
    } finally {
      stopWatch.abort();
      running.abort();
    }
    await Promise.all([rejected, skipped]);
    assert.equal((await afterAbort).stdout, 'ok');
    assert.deepEqual(events.splice(0), ['spawn', 'close', 'spawn', 'close']);
    assert.ok(killedPid > 0);
    assert.ok(pids[0] > 0);
    assert.throws(() => process.kill(pids[0], 0), { code: 'ESRCH' }, 'aborted parent survived');
    assert.throws(() => process.kill(killedPid, 0), { code: 'ESRCH' }, 'aborted fixture survived');

    pids.length = 0;
    const timed = runner.run(js('setTimeout(() => {}, 10000)'), { timeoutMs: 300 });
    const afterTimeout = runner.run(noOp);
    await assert.rejects(timed, { name: 'TimeoutError' });
    assert.equal((await afterTimeout).stdout, 'ok');
    assert.deepEqual(events, ['spawn', 'close', 'spawn', 'close']);
    assert.ok(pids[0] > 0);
    assert.throws(() => process.kill(pids[0], 0), { code: 'ESRCH' }, 'timed-out fixture survived');
    console.log('lifecycle: exact spawn/close FIFO, queued abort, active abort, and timeout verified');
    if (isWindows) {
      console.log('lifecycle: Windows abort killed the actual descendant PID');
      events.length = 0;
      for (const mode of ['abort', 'timeout'] as const) {
        const rootExit = new Promise<number>((accept) => { observeExit = accept; });
        await verifyOrphanCancellation(root, mode, rootExit, events);
      }
      const execFile = childProcess.execFile;
      Object.assign(childProcess, { execFile: (file: string, ...args: unknown[]) => Reflect.apply(execFile, undefined, [
        basename(file).toLowerCase() === 'powershell.exe' ? join(root, 'missing-powershell.exe') : file,
        ...args,
      ]) });
      syncBuiltinESMExports();
      try {
        const rootExit = new Promise<number>((accept) => { observeExit = accept; });
        await verifyOrphanCancellation(root, 'missing-tool', rootExit, events);
      } finally {
        childProcess.execFile = execFile;
        syncBuiltinESMExports();
      }
    }
  } finally {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  }
}

const root = await mkdtemp(resolve('.gflow-runner-verify-'));
try {
  await verifyInstallation(root);
  await verifyEnvAndArgv(root);
  await verifyTail();
  await verifyLifecycle(root);
  console.log(`gflow runner verification passed (${basename(node)}, zero Flow credits)`);
} finally {
  await rm(root, { recursive: true, force: true });
}
