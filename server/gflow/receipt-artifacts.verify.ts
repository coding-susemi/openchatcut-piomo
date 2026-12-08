import assert from 'node:assert/strict';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import ffmpeg from 'ffmpeg-static';
import sharp from 'sharp';
import { isolateVerifyHome } from '../../shared/verify-home.ts';
import type { GflowIdentity } from './receipt-store.ts';
import type { GflowProcessRunner } from './types.ts';

const identity: GflowIdentity = {
  operationId: 'op-gflow-evicted-1', projectId: 'project-a', fingerprint: 'image:test', kind: 'image',
};
const request = { ...identity, input: { aspect: '1:1', prompt: 'fixture' },
  registerProviderTask: async () => { throw new Error('Unexpected acceptance callback'); } };

function assertIsolated(home: string, path: string) {
  const rel = relative(home, path);
  assert.ok(rel && !isAbsolute(rel) && !rel.startsWith('..'), `DB must be inside temporary home: ${path}`);
}

async function contender() {
  assert.ok(process.send && process.env.GFLOW_VERIFY_HOME);
  const storage = await import('../storage/sqlite-store.ts');
  try {
    assertIsolated(process.env.GFLOW_VERIFY_HOME, storage.storePath());
    await storage.initializeSqliteProjectStore();
    if (process.argv.includes('--recover')) {
      const { GflowRecovery } = await import('./service.ts');
      const { GflowArtifacts } = await import('./artifacts.ts');
      const artifacts = new GflowArtifacts(join(process.env.GFLOW_VERIFY_HOME, 'uploads'));
      const operationId = 'op-fresh';
      const { readReceipt } = await import('./receipt-store.ts');
      const before = readReceipt(operationId);
      let calls = 0;
      const report = await new GflowRecovery({ async run() {
        calls++; throw new Error('Contending recovery called CLI');
      } }, artifacts).recover({ operationId, projectId: identity.projectId });
      process.send({
        state: report.state, status: 'recoveryStatus' in report ? report.recoveryStatus : null,
        untouched: JSON.stringify(before) === JSON.stringify(readReceipt(operationId)),
        hasStage: existsSync(artifacts.stagePath(operationId)), calls,
      });
      return;
    }
    const { claimReceipt } = await import('./receipt-store.ts');
    const go = once(process, 'message');
    process.send('ready');
    await go;
    process.send(claimReceipt(identity, 0));
  } finally {
    storage.closeSqliteProjectStore();
    process.disconnect();
  }
}

async function race(home: string) {
  const children: ChildProcess[] = [];
  const exits: Promise<unknown[]>[] = [];
  try {
    await Promise.all([0, 1].map(async () => {
      const child = fork(import.meta.filename, ['--claim'], {
        execArgv: ['--import', 'tsx'], env: { ...process.env, GFLOW_VERIFY_HOME: home },
      });
      children.push(child);
      exits.push(once(child, 'exit'));
      const message = await Promise.race([once(child, 'message'), exits.at(-1)!]);
      assert.equal(message[0], 'ready');
    }));
    const outcomes = children.map((child, index) => Promise.race([once(child, 'message'), exits[index]!]));
    for (const child of children) child.send('claim');
    assert.deepEqual((await Promise.all(outcomes)).map(([value]) => value).sort(), [false, true]);
    for (const [code] of await Promise.all(exits)) assert.equal(code, 0);
    return children[0]!.pid!;
  } finally {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.allSettled(exits);
  }
}

async function verify() {
  const home = await mkdtemp(join(tmpdir(), 'occ-gflow-receipt-'));
  const restore = isolateVerifyHome(home);
  const previousStore = process.env.OPENCHATCUT_GENERATION_JOB_STORE;
  process.env.OPENCHATCUT_GENERATION_JOB_STORE = join(home, 'profile', 'jobs.json');
  let close: (() => void) | undefined;
  try {
    const store = await import('../storage/sqlite-store.ts');
    close = store.closeSqliteProjectStore;
    assertIsolated(home, store.storePath());
    await store.initializeSqliteProjectStore();
    const receipts = await import('./receipt-store.ts');
    const project = await import('../plugins/project-store.ts');
    const { GflowArtifacts } = await import('./artifacts.ts');
    const { GflowRecovery, GflowSubmitter } = await import('./service.ts');
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
    const uploads = join(home, 'uploads');
    const artifacts = new GflowArtifacts(uploads);
    const id = identity.operationId;
    const calls: string[][] = [];
    const noCalls: GflowProcessRunner = { async run(args) {
      calls.push([...args]); throw new Error('Unexpected CLI call');
    } };
    const submitter = new GflowSubmitter(noCalls, 0, artifacts);
    const recovery = new GflowRecovery(noCalls, artifacts);

    const exitedPid = await race(home);
    // Deterministic persisted crash fixture: PID actually exited; no wall-clock sleep.
    function crashFence(operationId: string) {
      receipts.fenceReceipt(operationId, 'previous-process');
      store.updateGflowReceipt(operationId, (row) => ({
        state: row.state, lease: { ...row.lease!, pid: exitedPid, until: 0 },
      }));
    }
    assert.equal(receipts.readReceipt(id)?.state, 'prepared');
    crashFence(id);
    assert.throws(() => receipts.fenceReceipt(id, 'other-process'), /already fenced/);
    console.log('PASS independent processes: two claims, one winner, one durable fence');

    const fenced = receipts.readReceipt(id);
    const key = `gflow:receipt:${id}`;
    const document = `project:${identity.projectId}`;
    await project.mergeStoredEntries({ [document]: { id: identity.projectId } });
    assert.ok(Object.hasOwn((await project.readStore()).entries, document));
    assert.ok(!Object.hasOwn((await project.readStore()).entries, key));
    await assert.rejects(project.mergeStoredEntries({ [key]: 'forged' }), /invalid/);
    await assert.rejects(project.setStoredEntry(key, 'forged'), /invalid/);
    await assert.rejects(project.deleteStoredEntry(key), /invalid/);
    await project.deleteStoredEntry(document);
    assert.equal((await project.getStoredEntry(document)).found, false);
    assert.deepEqual(receipts.readReceipt(id), fenced);
    assert.equal((await store.sqliteReadEntry(key)).found, false);

    // No job-ledger entry exists: restart with only the receipt and a landed file.
    await writeFile(join(await artifacts.prepare(id), 'landed.png'), png);
    close();
    await store.initializeSqliteProjectStore();
    const completed = await recovery.recover(identity);
    assert.equal(completed.state, 'completed');
    assert.ok(completed.resultSnapshot?.source.startsWith('/media/uploads/'));
    assert.deepEqual(await readFile(join(uploads, basename(completed.resultSnapshot.source))), png);
    assert.deepEqual(await submitter.submit(request), completed);
    assert.deepEqual(receipts.readReceipt(id), completed);
    await assert.rejects(submitter.submit({ ...request, projectId: 'wrong' }), /conflict/);
    assert.equal(existsSync(artifacts.stagePath(id)), false);
    assert.deepEqual(calls, []);
    console.log('PASS project merge/snapshot/delete + evicted replay: DB receipt retained, 0 submits');

    const missing = { ...identity, operationId: 'op-gflow-crashed' };
    receipts.claimReceipt(missing, 0);
    crashFence(missing.operationId);
    const unknown = await recovery.recover(missing);
    assert.equal(unknown.state, 'submission_unknown');
    assert.equal(unknown.retryable, false);
    assert.deepEqual(await submitter.submit({ ...request, ...missing }), unknown);
    assert.deepEqual(receipts.readReceipt(missing.operationId), unknown);
    assert.deepEqual(calls, []);
    console.log('PASS crash before acceptance: staged output recovered; missing output nonretryable; 0 submits');

    const target = join(home, 'external');
    await mkdir(target);
    await writeFile(join(target, 'keep.png'), png);
    const linked = await artifacts.prepare('linked');
    // A junction is a real symlink/reparse point without Windows developer-mode privileges.
    await symlink(target, join(linked, 'bad.png'), 'junction');
    await assert.rejects(artifacts.publish('linked', 'image'), /Unsafe/);
    assert.equal(existsSync(linked), false);
    await symlink(target, artifacts.stagePath('linked-root'), 'junction');
    await assert.rejects(artifacts.publish('linked-root', 'image'), /Unsafe/);
    assert.deepEqual(await readFile(join(target, 'keep.png')), png);
    const corrupt = await artifacts.prepare('bad-probe');
    await writeFile(join(corrupt, 'bad.mp4'), 'not an MP4');
    await assert.rejects(artifacts.publish('bad-probe', 'video'));
    assert.equal(existsSync(corrupt), false);
    console.log('PASS symlink and corrupt video rejected; failed staging cleaned; unrelated file intact');

    const good = await artifacts.prepare('whole-video');
    const movie = join(good, 'whole.mp4');
    assert.ok(ffmpeg);
    await promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=12',
      '-t', '2', '-c:v', 'libx264', '-threads', '1', '-movflags', '+faststart', movie],
    { timeout: 15_000, windowsHide: true });
    const original = await readFile(movie);
    assert.ok(original.indexOf('moov') > 0 && original.indexOf('moov') < original.indexOf('mdat'));
    assert.ok(await artifacts.publish('whole-video', 'video'));
    const beforePartial = await readdir(uploads);
    const partial = await artifacts.prepare('partial-video');
    const half = original.subarray(0, Math.floor(original.length / 2));
    await writeFile(join(partial, 'partial.mp4'), half);
    await assert.rejects(artifacts.publish('partial-video', 'video'), undefined, 'half-MP4 published');
    assert.equal(existsSync(partial), false);
    assert.deepEqual(await readdir(uploads), beforePartial);
    console.log(`PASS fast-start MP4 ${original.length} bytes published; ${half.length}-byte half rejected; no upload or staging`);

    const partialImage = await artifacts.prepare('partial-image');
    const idat = png.indexOf('IDAT');
    assert.ok(idat > 0);
    await writeFile(join(partialImage, 'partial.png'), png.subarray(0, idat + 6));
    await assert.rejects(artifacts.publish('partial-image', 'image'));
    assert.equal(existsSync(partialImage), false);
    assert.deepEqual(await readdir(uploads), beforePartial);

    const renamed = { ...identity, operationId: 'op-renamed-before-settlement' };
    receipts.claimReceipt(renamed, 0);
    crashFence(renamed.operationId);
    const before = await readdir(uploads);
    const stage = await artifacts.prepare(renamed.operationId);
    await writeFile(join(stage, 'ready.png'), png);
    const gated = new GflowArtifacts(uploads, async (file) => {
      assert.deepEqual(await readFile(file), png);
      assert.deepEqual((await readdir(uploads)).filter((name) => name !== basename(stage)), before);
    });
    const published = await gated.publish(renamed.operationId, 'image');
    assert.ok(published);
    assert.equal(receipts.readReceipt(renamed.operationId)?.state, 'dispatch_fenced');
    const afterRename = await recovery.recover(renamed);
    assert.deepEqual(afterRename.resultSnapshot, published);
    assert.deepEqual(calls, []);
    console.log('PASS upload invisible during probe; post-rename crash recovered without CLI');

    const remote = { ...identity, operationId: 'op-remote' };
    receipts.claimReceipt(remote, 0);
    crashFence(remote.operationId);
    receipts.recordOutcome(remote.operationId, { state: 'dispatch_fenced', mediaId: 'remote-1' }, 'previous-process');
    await writeFile(join(await artifacts.prepare(remote.operationId), 'truncated.png'), 'partial');
    const ok = (payload: unknown) => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' });
    const remoteCalls: string[][] = [];
    const fetched = await new GflowRecovery({ async run(argv) {
      remoteCalls.push([...argv]);
      if (argv[1] === 'media') return ok({ media_id: 'remote-1', state: 'generated', local_files: [] });
      const path = argv[argv.indexOf('--out') + 1]!;
      await writeFile(path, png);
      return ok({ media_id: 'remote-1', path, bytes: png.length });
    } }, artifacts).recover(remote);
    assert.deepEqual(remoteCalls.map((argv) => argv.slice(0, 3)), [
      ['data', 'media', 'remote-1'], ['data', 'download', 'remote-1'],
    ]);
    assert.equal(fetched.state, 'completed');
    assert.deepEqual(receipts.readReceipt(remote.operationId), fetched);
    console.log('PASS remote recovery used only data media + data download; 0 submits');

    const fresh = { ...request, operationId: 'op-fresh' };
    let submits = 0;
    let accepted = 0;
    let competingRecovery: unknown;
    const freshSubmitter = new GflowSubmitter({ async run(argv) {
      assert.deepEqual(argv.slice(0, 2), ['image', 't2i']);
      assert.equal(receipts.readReceipt(fresh.operationId)?.state, 'dispatch_fenced');
      submits++;
      // A holds the dispatch inside this runner, before its first output byte.
      const child = fork(import.meta.filename, ['--recover'], {
        execArgv: ['--import', 'tsx'], env: { ...process.env, GFLOW_VERIFY_HOME: home }, timeout: 20_000,
      });
      const exit = once(child, 'exit');
      [competingRecovery] = await Promise.race([once(child, 'message'), exit]);
      assert.equal((await exit)[0], 0);
      const path = join(argv[argv.indexOf('--out') + 1]!, 'image.png');
      await writeFile(path, png);
      return ok({ status: 'ok', images: [{ media_name: 'fresh-1', fife_url: 'https://example.invalid/a', local_path: path }] });
    } }, 0, artifacts);
    const freshRequest = { ...fresh, async registerProviderTask(provider: 'gflow', mediaId: string) {
      assert.equal(provider, 'gflow');
      assert.equal(receipts.readReceipt(fresh.operationId)?.mediaId, mediaId);
      accepted++;
    } };
    const [one, two, recovered] = await Promise.all([
      freshSubmitter.submit(freshRequest), freshSubmitter.submit(freshRequest), recovery.recover(fresh),
    ]);
    assert.deepEqual(competingRecovery, { state: 'dispatch_fenced', status: 'not_recoverable_yet',
      untouched: true, hasStage: true, calls: 0 });
    assert.equal(one.state, 'completed');
    assert.deepEqual(one, two);
    assert.deepEqual(one, recovered);
    assert.equal(submits, 1);
    assert.equal(accepted, 1);
    assert.deepEqual(receipts.readReceipt(fresh.operationId), one);
    assert.deepEqual(await readFile(join(uploads, basename(one.resultSnapshot!.source))), png);
    console.log('PASS process B deferred without touching DB/staging; A completed with original bytes: 1 dispatch, 0 resubmits');
    console.log('PASS two submitters: one fixture dispatch after fence, one acceptance callback, 0 real CLI calls');
  } finally {
    try { close?.(); } finally {
      restore();
      if (previousStore === undefined) delete process.env.OPENCHATCUT_GENERATION_JOB_STORE;
      else process.env.OPENCHATCUT_GENERATION_JOB_STORE = previousStore;
      await rm(home, { recursive: true, force: true });
    }
  }
}

(process.argv.includes('--claim') || process.argv.includes('--recover') ? contender() : verify()).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
