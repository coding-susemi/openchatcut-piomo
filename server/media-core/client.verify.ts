import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scanVideoHighlights } from '../plugins/yt-dlp-highlights.ts';
import { summarizeHighlights } from '../plugins/yt-dlp-highlight-signals.ts';
import { CoreError, mediaCoreBinary, requestCore } from './client.ts';
import { verifyCoreLifecycle, verifyAbsentInstall } from './lifecycle.verify-support.ts';
import { withCoreFallback } from './fallback.ts';
import { encodeFrame, FrameDecoder, MAX_FRAME } from './framing.ts';
import { scoreTracks } from './highlights.ts';
import { mediaCoreAsset } from '../../desktop/runtime-preflight.ts';
import { stageMediaCore } from '../../desktop/prepare-target.mts';

const tmp = await mkdtemp(join(tmpdir(), 'occ-client-verify-'));
const env = { core: process.env.OPENCHATCUT_MEDIA_CORE, downloader: process.env.OPENCHATCUT_YTDLP };
const setCore = (v?: string) => {
  if (v === undefined) delete process.env.OPENCHATCUT_MEDIA_CORE; else process.env.OPENCHATCUT_MEDIA_CORE = v;
};
const raw = (n: number) => JSON.stringify({
  replayChatItemAction: { videoOffsetTimeMsec: String(n * 100),
    actions: [{ addChatItemAction: { item: { liveChatTextMessageRenderer: {
      authorName: { simpleText: `viewer${n % 64}` }, message: { runs: [{ text: `comment ${n % 100} !!` }] },
      authorPhoto: { thumbnails: [{ url: `https://example.invalid/profiles/${n % 64}/avatar.png`, height: 32, width: 32 }] },
    } } } }] },
});
try {
  const frame = encodeFrame({ test: true }, Buffer.from([0, 128, 255]));
  const decoder = new FrameDecoder();
  let seen = 0;
  for (const b of Buffer.concat([frame, frame])) decoder.push(Buffer.from([b]), f => {
    ++seen; assert.deepEqual(f.header, { test: true }); assert.deepEqual([...f.payload], [0, 128, 255]);
  });
  assert.equal(seen, 2);
  assert.throws(() => decoder.push(Buffer.alloc(8, 255), () => {}), /length/);
  const handshake = encodeFrame({ reqId: 0, type: 'handshake', version: 1, maxFrameBytes: MAX_FRAME, ops: ['test'] });
  const fake = join(tmp, 'fake.cjs');
  const receipt = join(tmp, 'pid.json');
  const header = `const fs = require('node:fs');const os = require('node:os');
    fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify([process.pid, os.tmpdir()]));
    fs.writeFileSync(require('node:path').join(os.tmpdir(),'spill'), 'test');`;
  const job = (signal?: AbortSignal) => requestCore('test', {}, { executable: process.execPath, args: [fake], signal });
  async function gone() {
    const [pid, scratch] = JSON.parse(await readFile(receipt, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(scratch), false);
    await rm(receipt);
  }
  const rejectionCodes = ['invalid_frame', 'incompatible_handshake', 'worker_exit'];
  for (const [index, body] of [
    `process.stdin.once('data',()=>process.stdout.write(Buffer.alloc(8,255)));`,
    `process.stdin.once('data',()=>process.stdout.write(Buffer.from('${encodeFrame({
      reqId: 0, type: 'handshake', version: 2, maxFrameBytes: MAX_FRAME, ops: ['test'],
    }).toString('base64')}', 'base64')));`,
    `process.stdin.once('data',()=>{process.stdout.write(Buffer.from('${handshake.toString('base64')}','base64'));
      process.stdin.once('data',()=>process.kill(process.pid,'SIGKILL'));});`,
  ].entries()) {
    await writeFile(fake, header + body);
    let rejection: unknown;
    const result = await withCoreFallback(async () => {
      try { return (await job()).header.status; }
      catch (e) { rejection = e; throw e; }
    }, async () => 'fallback');
    assert.ok(rejection instanceof CoreError);
    assert.equal(rejection.code, rejectionCodes[index]);
    assert.match(rejection.message, [/invalid media-core frame length/, /incompatible media-core handshake/,
      /media-core exited \((SIGKILL|[1-9]\d*)\)/][index]!);
    assert.deepEqual(result, { backend: 'js', value: 'fallback' }); await gone();
  }
  await writeFile(fake, header + `process.stdin.once('data',()=>{process.stdout.write(Buffer.from('${handshake.toString('base64')}','base64'));
    process.stdin.once('data',()=>fs.writeFileSync(${JSON.stringify(join(tmp, 'active'))},'1'));});`);
  const controller = new AbortController();
  const aborted = assert.rejects(job(controller.signal), { name: 'AbortError' });
  for (let i = 0; !existsSync(join(tmp, 'active')); ++i) { assert.ok(i < 500); await delay(10); }
  controller.abort(); await aborted; await gone();

  const native = await mediaCoreBinary();
  await verifyAbsentInstall(tmp);
  await verifyCoreLifecycle(tmp, native);
  setCore(join(tmp, 'nonexistent'));
  assert.equal(await mediaCoreBinary(), null);
  const chat = join(tmp, 'fixture.live_chat.json');
  await writeFile(chat, [raw(0),raw(1),raw(2)].join('\r\n'));
  assert.equal((await scoreTracks(chat, [])).backend, 'js');
  assert.equal(mediaCoreAsset(tmp, 'darwin', 'arm64').required, false);
  assert.equal(mediaCoreAsset(tmp, 'win32', 'x64').path, join(tmp, 'occ-media-core','win32-x64','occ-media-core.exe'));
  const triple = join(tmp, 'rust/target/x86_64-pc-windows-msvc/release');
  await mkdir(triple, { recursive: true });
  await writeFile(join(triple, 'occ-media-core.exe'), 'target-specific');
  await stageMediaCore(tmp, 'win32-x64');
  const stage = join(tmp, 'desktop-dist/occ-media-core');
  assert.equal(await readFile(join(stage, 'win32-x64/occ-media-core.exe'), 'utf8'), 'target-specific');
  await rm(triple, { recursive: true });
  await stageMediaCore(tmp, 'win32-x64');
  assert.deepEqual(await readdir(join(stage, 'win32-x64')), []);
  await stageMediaCore(tmp, 'darwin-arm64');
  assert.deepEqual(await readdir(join(stage, 'darwin-arm64')), []);

  const input = { url: 'https://youtu.be/fixture', cookieMode: 'none' as const, padBeforeSeconds: 20,
    padAfterSeconds: 40, maxResults: 8 };
  process.env.OPENCHATCUT_YTDLP = process.execPath;
  const dirs: string[] = [];
  const scan = () => scanVideoHighlights(input, async (_bin, args) => {
    const dir = dirname(args[args.indexOf('-o') + 1]!);
    dirs.push(dir);
    await link(chat, join(dir, 'fixture.live_chat.json'));
    await writeFile(join(dir, 'fixture.info.json'), JSON.stringify({ title: 'fixture', duration: 20000 }));
    await writeFile(join(dir, 'fixture.en.vtt'), 'WEBVTT\n\n00:01:01.000 --> 00:01:03.000\nwow!!\n');
    return { code: 0, stdout: '', stderr: '' };
  });
  const js = await scan();
  assert.equal(js.ok, true);
  if (native) {
    setCore(native);
    const direct = await scoreTracks(chat, []);
    assert.equal(direct.backend, 'sidecar');
    assert.deepEqual(await scan(), js);
    const dispatch = channel('openchatcut.media-core.dispatched');
    let killed: number | undefined;
    const terminate = (msg: unknown) => {
      const { op, pid } = msg as { op: string; pid: number };
      if (op === 'scoreHighlights') { killed = pid; process.kill(pid, 'SIGKILL'); }
    };
    dispatch.subscribe(terminate);
    try {
      const failed = await scoreTracks(chat, []);
      assert.equal(failed.backend, 'js');
      assert.ok(killed);
      assert.throws(() => process.kill(killed!, 0), { code: 'ESRCH' });
      assert.deepEqual(failed.value.moments[0]?.samples, direct.value.moments[0]?.samples);
    } finally { dispatch.unsubscribe(terminate); }
    const pcm = await requestCore('pcmPeaks', { samplesPerBin: 1 }, { payload: Buffer.from([0,128,0,64]) });
    assert.deepEqual([...pcm.payload], [232,3,244,1]);
  }
  await writeFile(chat, Buffer.alloc(256 * 1024 + 1, 32));
  if (native) {
    let nativeLimit: unknown;
    let retries = 0;
    await assert.rejects(withCoreFallback(async () => {
      try { return await requestCore('scoreHighlights', { chatPath: chat }); }
      catch (error) { nativeLimit = error; throw error; }
    }, async () => { ++retries; throw Error('unexpected JS retry'); }), (e: unknown) =>
      e === nativeLimit && e instanceof CoreError && e.code === 'limit_reached' && e.message === 'line bytes');
    assert.equal(retries, 0);
    await assert.rejects(scoreTracks(chat, []), { code: 'limit_reached', message: 'line bytes' });
  }
  assert.equal((await scan()).code, 'limit_reached');
  setCore(join(tmp, 'missing'));
  assert.equal((await scan()).code, 'limit_reached');
  if (process.env.OCC_CORE_BENCH) {
    assert.ok(native, 'benchmark requires release sidecar');
    const f = await open(chat, 'w');
    let bytes = 0, lines = 0;
    try {
      while (bytes < 65 * 1024 * 1024) {
        const block = Array.from({ length: 512 }, () => {
          const n = lines++;
          return raw(process.env.OCC_CORE_BENCH === 'unordered' ? (n * 104729) % 212051 : n) + '\n';
        }).join('');
        await f.writeFile(block); bytes += Buffer.byteLength(block);
      }
    } finally { await f.close(); }
    const runs: number[][] = [[], []];
    let reference;
    let observed: unknown;
    const scores = channel('openchatcut.media-core.scoreHighlights');
    const observe = (v: unknown) => { observed = v; };
    scores.subscribe(observe);
    for (const idx of [1,0,0,1,1,0,0,1,1,0]) {
      setCore(idx ? join(tmp, 'missing') : native);
      observed = undefined;
      const t = performance.now();
      const result = await scan();
      runs[idx]!.push(performance.now() - t);
      assert.equal(result.ok, true);
      assert.equal((observed as { backend: string } | undefined)?.backend, idx ? 'js' : 'sidecar');
      reference ??= result;
      assert.deepEqual(result, reference);
    }
    scores.unsubscribe(observe);
    const [sidecar, fallback] = runs.map(a => a.sort((x,y) => x-y)[Math.floor(a.length / 2)]!);
    const legacyRuns = [];
    for (let i = 0; i < 3; ++i) {
      const start = performance.now();
      const result = summarizeHighlights({ liveChat: await readFile(chat, 'utf8'), heatmap: [], durationSeconds: 20000,
        title: 'fixture', captions: ['WEBVTT\n\n00:01:01.000 --> 00:01:03.000\nwow!!\n'] }, input);
      legacyRuns.push(performance.now() - start);
      assert.deepEqual(result, reference);
    }
    const legacy = legacyRuns.sort((x,y) => x-y)[1]!;
    setCore(native);
    const bare = performance.now();
    const bareScore = await requestCore('scoreHighlights', { chatPath: chat });
    const bareNativeMs = performance.now() - bare;
    assert.equal(bareScore.header.bytesRead, bytes);
    console.log(JSON.stringify({ order: process.env.OCC_CORE_BENCH, bytes: (await stat(chat)).size, lines, runs, sidecar, fallback,
      legacyRuns, legacy, bareNativeMs, parity: true, gainPercent: 100*(1-sidecar!/fallback!), legacyGainPercent: 100*(1-sidecar!/legacy) }));
    assert.ok(sidecar! <= 0.8 * fallback!, 'native scan must be at least 20% faster than streaming JS');
    if (process.env.OCC_CORE_BENCH === 'ordered') assert.ok(sidecar! <= 434, 'ordered native median must meet 434 ms baseline');
  }
  assert.ok(dirs.every(dir => !existsSync(dir)));
  console.log(`client.verify: version, malformed frames, SIGKILL, abort, scratch cleanup, limits, backend identity passed; native=${!!native}`);
} finally {
  setCore(env.core);
  if (env.downloader === undefined) delete process.env.OPENCHATCUT_YTDLP; else process.env.OPENCHATCUT_YTDLP = env.downloader;
  await rm(tmp, { recursive: true, force: true });
  assert.equal(await readdir(tmp).catch(() => null), null);
}
