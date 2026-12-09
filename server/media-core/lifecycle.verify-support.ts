import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { requestCore } from './client.ts';
import { encodeFrame, MAX_FRAME } from './framing.ts';

const q = JSON.stringify;
function runNode(script: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script],
    { env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (result.error) throw result.error;
  return result;
}

export async function verifyAbsentInstall(tmp: string) {
  // Isolate module-relative release lookup without renaming a binary that
  // another verifier (or a real application) might currently be using.
  const root = join(tmp, 'absent-install');
  const core = join(root, 'server/media-core');
  await mkdir(core, { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  for (const name of ['client.ts','framing.ts','fallback.ts','session.ts','../media-process.ts']) {
    await copyFile(new URL(name, import.meta.url), join(core, name));
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: '' };
  // Environment keys are case-insensitive on Windows.
  for (const key of Object.keys(env)) if (key !== 'PATH' && key.toUpperCase() === 'PATH') delete env[key];
  delete env.OPENCHATCUT_MEDIA_CORE;
  const url = (name: string) => q(pathToFileURL(join(core, name)).href);
  const p = runNode(`
    import assert from 'node:assert/strict';
    Object.defineProperty(process,'resourcesPath',{value:${q(join(root, 'resources'))}});
    const {mediaCoreBinary,requestCore} = await import(${url('client.ts')});
    const {withCoreFallback} = await import(${url('fallback.ts')});
    assert.equal(process.env.OPENCHATCUT_MEDIA_CORE,undefined);
    assert.equal(process.env.PATH,'');
    assert.equal(await mediaCoreBinary(),null);
    await assert.rejects(requestCore('test'),{code:'unavailable'});
    let retries=0;
    assert.deepEqual(await withCoreFallback(()=>requestCore('test'),async()=>++retries),{backend:'js',value:1});
  `, env);
  assert.equal(p.status, 0, p.stderr);
}

async function assertGone(pid: number) {
  for (let i = 0; i < 100; ++i) {
    try { process.kill(pid, 0); } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      return;
    }
    await delay(20);
  }
  assert.fail(`session process ${pid} survived shutdown`);
}

export async function verifyCoreLifecycle(tmp: string, native: string | null) {
  const worker = join(tmp, 'tree.cjs'), receipt = join(tmp, 'tree.json');
  const hello = encodeFrame({ reqId: 0, type: 'handshake', version: 1, maxFrameBytes: MAX_FRAME, ops: ['test'] });
  const reply = encodeFrame({ reqId: 1, type: 'result', status: 'ok' });
  // A real grandchild pins a spill file and acknowledges startup before the
  // test interrupts the parent. Timeout only bounds a failing harness.
  await writeFile(worker, `
    const fs=require('node:fs'),scratch=require('node:os').tmpdir();
    process.stdin.once('data',()=>{
      process.stdout.write(Buffer.from('${hello.toString('base64')}','base64'));
      process.stdin.once('data',()=>{
        const announce=g=>fs.writeFileSync(${q(receipt)},JSON.stringify({pid:process.pid,grand:g,scratch}));
        if(process.argv[2]==='normal'){
          announce(null); process.stdout.write(Buffer.from('${reply.toString('base64')}','base64')); return;
        }
        const grand=require('node:child_process').spawn(process.execPath,['-e',
          "require('node:fs').openSync(require('node:path').join(require('node:os').tmpdir(),'spill'),'w');process.send('ready');setTimeout(()=>process.exit(1),12000)"
        ],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
        grand.on('message',()=>announce(grand.pid));
        process.stdin.resume();
      });
    });
  `);
  async function readReceipt() {
    const row = JSON.parse(await readFile(receipt, 'utf8')) as { pid: number; grand: number | null; scratch: string };
    await rm(receipt);
    return row;
  }
  const work = (mode: string, signal?: AbortSignal) => requestCore('test', {}, {
    executable: process.execPath, args: [worker, mode], signal,
  });
  assert.equal((await work('normal')).header.status, 'ok');
  const closed = await readReceipt();
  await assertGone(closed.pid);
  assert.equal(existsSync(closed.scratch), false);
  const controller = new AbortController();
  const done = assert.rejects(work('tree', controller.signal), { name: 'AbortError' });
  try {
    for (let i = 0; !existsSync(receipt); ++i) { assert.ok(i < 500); await delay(10); }
  } finally { controller.abort(); }
  await done;
  const cancelled = await readReceipt();
  assert.ok(cancelled.grand);
  await Promise.all([assertGone(cancelled.pid), assertGone(cancelled.grand)]);
  assert.equal(existsSync(cancelled.scratch), false);

  const parentTemp = await mkdtemp(join(tmp, 'parent-temp-'));
  const env = { ...process.env, TMP: parentTemp, TEMP: parentTemp, TMPDIR: parentTemp };
  const parent = runNode(`
    import {existsSync} from 'node:fs';
    import {requestCore} from ${q(new URL('./client.ts', import.meta.url).href)};
    const check=setInterval(()=>{if(existsSync(${q(receipt)}))process.exit(41);},10);
    await requestCore('test',{}, {executable:process.execPath,args:[${q(worker)},'tree']});
    clearInterval(check);
  `, env);
  assert.equal(parent.status, 41, parent.stderr);
  const exited = await readReceipt();
  assert.ok(exited.grand);
  await Promise.all([assertGone(exited.pid), assertGone(exited.grand)]);
  assert.equal(existsSync(exited.scratch), false);
  assert.deepEqual((await readdir(parentTemp)).filter(n => n.startsWith('occ-core-session-')), []);

  if (native) {
    // No Node session manager at all: the native worker sees EOF and must
    // release its own empty root; a generic TMPDIR without opt-in survives.
    for (const marked of [false,true]) {
      const dir = await mkdtemp(join(tmp, 'occ-core-session-'));
      const childEnv = { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir, OCC_CORE_SESSION: marked ? dir : '' };
      const child = spawnSync(native, [], { input: encodeFrame({ op:'handshake', reqId:0, version:1 }),
        env: childEnv, windowsHide: true, timeout: 5000 });
      assert.equal(child.status, 0, child.stderr?.toString());
      assert.equal(existsSync(dir), !marked);
    }
  }
  console.log(`lifecycle: exit=${parent.status}, reaped=${exited.pid}/${exited.grand}, abort=${cancelled.pid}/${cancelled.grand}, session directories absent`);
}
