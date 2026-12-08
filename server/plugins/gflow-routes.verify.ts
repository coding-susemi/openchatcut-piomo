import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import ffmpeg from 'ffmpeg-static';
import sharp from 'sharp';
import type { ViteDevServer, Plugin } from 'vite';
import { isolateVerifyHome } from '../../shared/verify-home.ts';
import type { GflowProcessRunner } from '../gflow/types.ts';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const handlers = new Map<string, Handler>();
const vite = {
  middlewares: { use: (path: string, handler: Handler) => handlers.set(path, handler) },
  config: { logger: { error: (message: string) => console.log(message) } },
} as unknown as ViteDevServer;
function mount(plugin: Plugin) {
  if (typeof plugin.configureServer !== 'function') throw new Error('Expected configureServer function');
  return plugin.configureServer.call({} as never, vite);
}
const http = createServer((req, res) => {
  const handler = handlers.get(req.url ?? '');
  if (handler) handler(req, res);
  else { res.statusCode = 404; res.end(); }
});
const home = await mkdtemp(join(process.cwd(), '.gflow-route-fixture-'));
const restoreHome = isolateVerifyHome(home);
const oldProfile = process.env.OPENCHATCUT_DEV_PROFILE_ID;
const oldDataDir = process.env.OPENCHATCUT_DATA_DIR;
process.env.OPENCHATCUT_DEV_PROFILE_ID = randomUUID();
process.env.OPENCHATCUT_DATA_DIR = home;
const storage = await import('../storage/sqlite-store.ts');
const oldStrict = process.env.GFLOW_STRICT_ZERO_SPEND;
const oldCap = process.env.GFLOW_MAX_CREDITS;
let unblockImage: (() => void) | undefined;
try {
  assert.ok(storage.storePath().toLowerCase().startsWith(home.toLowerCase()));
  delete process.env.GFLOW_STRICT_ZERO_SPEND;
  process.env.GFLOW_MAX_CREDITS = '6';
  const { imageGenerationPlugin } = await import('./image.ts');
  const { videoGenerationPlugin } = await import('./video.ts');
  const { generationProgressPlugin } = await import('./generation-jobs.ts');
  const { cleanOldJobs, jobs, loadPersistedJobs, persistJobs } = await import('./generation-job-store.ts');
  const { resumeRestoredJobs } = await import('./generation-job-lifecycle.ts');
  const { claimReceipt, fenceReceipt, readReceipt, withReceiptLease, recordOutcome } = await import('../gflow/receipt-store.ts');
  const { uploadDir } = await import('../media-dir.ts');
  const uploads = uploadDir();
  assert.ok(!relative(home, uploads).startsWith('..'));
  await mkdir(uploads, { recursive: true });
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer();
  await writeFile(join(uploads, 'frame.png'), png);
  const fixtureVideo = join(home, 'fixture.mp4');
  assert.ok(ffmpeg, 'verification needs the installed ffmpeg fixture generator');
  await promisify(execFile)(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=16x16:r=5:d=1', '-pix_fmt', 'yuv420p', fixtureVideo]);
  const imageGate = new Promise<void>((resolve) => { unblockImage = resolve; });
  const projectId = 'project-fixture';
  const imageId = 'op-gflow-evicted-1';
  const videoId = 'op-gflow-video-1';
  const calls: string[][] = [];
  const dispatches: string[][] = [];
  const balance = 4;
  let unfinishedState = 'still_running';
  const output = (value: object) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const runner: GflowProcessRunner = {
    async run(argv) {
      calls.push([...argv]);
      if (argv[0] === 'models') return output({
        image: { models: [], aspects: [] },
        video: { models: [{ name: 'Fixture Video', aliases: ['fixture-video'], default: true, durations: [5], max_duration: 5, ref_cap: 2 }],
          aspects: [{ ratio: '16:9' }], tiers: [] },
      });
      if (argv[0] === 'credits') return output({ credits: balance });
      if (argv[0] === 'data' && argv[1] === 'media') {
        assert.ok(argv.includes('--check'));
        return output({ media_id: argv[2], state: argv[2] === 'unfinished-media-id' ? unfinishedState : 'failed', local_files: [] });
      }
      if (argv[0] === 'data' && argv[1] === 'download') {
        assert.equal(argv[2], 'unfinished-media-id');
        const path = argv[argv.indexOf('--out') + 1]!;
        await copyFile(fixtureVideo, path);
        return output({ media_id: argv[2], path, bytes: (await stat(path)).size });
      }
      dispatches.push([...argv]);
      const arg = (name: string) => argv[argv.indexOf(name) + 1]!;
      assert.equal(arg('--count'), '1');
      assert.equal(argv.includes('--no-max-credits'), false);
      if (argv[0] === 'image') {
        assert.equal(readReceipt(imageId)?.state, 'dispatch_fenced');
        assert.equal(dirname(arg('--out')), uploads);
        assert.equal(argv.at(-2), '--');
        assert.equal(argv.at(-1), '--profile renderer-text');
        await imageGate;
        const path = join(arg('--out'), 'output.png');
        await writeFile(path, png);
        return output({ status: 'ok', images: [{ media_name: 'fixture-image', local_path: path, fife_url: 'https://example.invalid/image' }] });
      }
      if (argv[0] !== 'video') throw new Error(`Unexpected fixture runner argv: ${JSON.stringify(argv)}`);
      assert.equal(argv[1], 'i2v');
      assert.equal(calls.at(-2)?.[0], 'credits', 'balance must be refreshed before dispatch');
      assert.equal(arg('--max-credits'), String(balance));
      assert.equal(arg('--initial-frame'), join(uploads, 'frame.png'));
      const fenced = readReceipt(videoId);
      assert.equal(fenced?.state, 'dispatch_fenced');
      assert.equal(fenced?.maxCredits, balance);
      assert.equal(jobs.get(videoId)?.timestamps.acceptedAt, undefined);
      console.log(`video at dispatch: receipt=${fenced.state}, maxCredits=${fenced.maxCredits}, acceptedAt=undefined`);
      const path = join(arg('--out-dir'), 'output.mp4');
      await copyFile(fixtureVideo, path);
      return output({ status: 'ok', succeeded: true, media_id: 'fixture-video-1', local_path: path });
    },
  };
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  handlers.set('/v1/images/generations', (req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  });
  await mount(imageGenerationPlugin({ baseUrl: origin, apiKey: 'fixture', gflowRunner: runner } as Parameters<typeof imageGenerationPlugin>[0]));
  await mount(videoGenerationPlugin({ gflowRunner: runner } as Parameters<typeof videoGenerationPlugin>[0]));
  await mount(generationProgressPlugin());
  async function post(route: string, data: object) {
    const response = await fetch(`${origin}/generate/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      signal: AbortSignal.timeout(8000),
    });
    return { status: response.status, body: await response.json() };
  }
  const progress = async (id: string, action = 'wait', scope = projectId) => {
    const response = await post('progress', { target: 'generation', action, timeoutSeconds: 4, jobIds: [id], projectId: scope });
    assert.equal(response.status, 200);
    return response.body.reports[0];
  };
  const videoRequest = { model: 'gflow', projectId, prompt: 'Fixture video', durationSeconds: 5, maxCredits: 8,
    firstFramePath: '/media/uploads/frame.png', gflowModel: 'fixture-video', operationId: videoId };
  process.env.GFLOW_STRICT_ZERO_SPEND = '1';
  const refused = await post('video', videoRequest);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'gflow.validation.strictZeroSpend');
  assert.equal(readReceipt(videoId), null);
  assert.equal(calls.length, 0);
  const imageRequest = { model: 'gflow', projectId, prompt: '--profile renderer-text', aspectRatio: '16:9',
    operationId: imageId, outDir: 'renderer-supplied-path', profileName: 'renderer-supplied-profile' };
  const image = await post('image', imageRequest);
  assert.equal(image.status, 202, `gflow still must enqueue: ${JSON.stringify(image.body)}`);
  assert.equal(image.body.status, 'queued');
  assert.notEqual((await progress(imageId, 'status')).status, 'succeeded', 'HTTP 202 must precede CLI completion');
  unblockImage?.();
  const still = await progress(imageId);
  assert.equal(still.status, 'succeeded', JSON.stringify(still));
  assert.equal(still.result.durationSeconds, 3);
  assert.equal(still.projectId, projectId);
  assert.equal(readReceipt(imageId)?.state, 'completed');
  const gpt = await post('image', { model: 'gpt-image-2', prompt: 'Fixture GPT still' });
  assert.equal(gpt.status, 200, JSON.stringify(gpt.body));
  assert.equal(gpt.body.paths.length, 1);
  console.log('HTTP image=202 before completion; 3s still, gpt-image-2=200, strict-zero video=400 (no receipt or runner calls)');
  delete process.env.GFLOW_STRICT_ZERO_SPEND;
  for (const invalid of [{ maxCredits: undefined }, { maxCredits: '3' }, { maxCredits: 0 }, { maxCredits: 1.5 },
    { firstFramePath: join(uploads, 'frame.png') }, { firstFramePath: '/media/uploads/../frame.png' },
    { gflowMode: 'r2v' }, { prompt: { text: 'bad shape' } }, { operationId: ['invalid'] }]) {
    assert.equal((await post('video', { ...videoRequest, ...invalid })).status, 400, JSON.stringify(invalid));
  }
  assert.equal((await post('image', { ...imageRequest, prompt: 'bad\0prompt' })).status, 400);
  assert.equal(readReceipt(videoId), null);
  assert.equal(dispatches.length, 1);
  assert.equal((await post('video', videoRequest)).status, 202);
  assert.equal((await post('video', videoRequest)).status, 202);
  const video = await progress(videoId);
  assert.equal(video.status, 'succeeded', JSON.stringify(video));
  assert.equal(video.result.durationSeconds, 1);
  assert.equal(readReceipt(videoId)?.state, 'completed');
  assert.equal(dispatches.filter(([kind]) => kind === 'video').length, 1);

  const restartId = 'op-gflow-restart-1';
  const identity = { operationId: restartId, projectId, kind: 'video' as const, fingerprint: 'fixture-restart' };
  assert.equal(claimReceipt(identity, 3), true);
  fenceReceipt(restartId, 'crashed-fixture-owner');
  await withReceiptLease(restartId, 'crashed-fixture-owner', async () =>
    recordOutcome(restartId, { state: 'dispatch_fenced', mediaId: 'prior-media-id' }, 'crashed-fixture-owner'));
  const original = jobs.get(videoId)!;
  const seedJob = (id: string, fingerprint: string) => jobs.set(id, {
    ...original, id, params: { projectId, kind: identity.kind, fingerprint },
    status: 'running', result: undefined, results: undefined, providerTaskId: undefined, expiryTimer: undefined,
    timestamps: { createdAt: Date.now(), submittedAt: Date.now(), updatedAt: Date.now() },
  });
  seedJob(restartId, identity.fingerprint);
  const unfinishedId = 'op-gflow-unfinished-1';
  const unfinished = { ...identity, operationId: unfinishedId, fingerprint: 'fixture-unfinished' };
  assert.equal(claimReceipt(unfinished, 3), true);
  fenceReceipt(unfinishedId, 'unfinished-fixture-owner');
  await withReceiptLease(unfinishedId, 'unfinished-fixture-owner', async () =>
    recordOutcome(unfinishedId, { state: 'dispatch_fenced', mediaId: 'unfinished-media-id' }, 'unfinished-fixture-owner'));
  seedJob(unfinishedId, unfinished.fingerprint);
  await persistJobs();
  for (const job of jobs.values()) clearTimeout(job.expiryTimer);
  jobs.clear();
  storage.closeSqliteProjectStore();
  await loadPersistedJobs();
  assert.equal(jobs.get(restartId)?.timestamps.acceptedAt, undefined);
  assert.equal(readReceipt(restartId)?.state, 'dispatch_fenced');
  await resumeRestoredJobs();
  const recovered = await progress(restartId);
  assert.equal(recovered.status, 'failed', JSON.stringify(recovered));
  assert.equal(recovered.retryable, false);
  assert.equal(readReceipt(restartId)?.state, 'failed');
  assert.ok(calls.some(([type, action, id]) => type === 'data' && action === 'media' && id === 'prior-media-id'));
  assert.equal(dispatches.length, 2, 'restart must perform zero generation resubmits');
  console.log(`restart from SQLite: GflowRecovery checked prior media; receipt=failed, retryable=${recovered.retryable}, resubmits=0`);

  const pending = await progress(unfinishedId);
  assert.equal(readReceipt(unfinishedId)?.state, 'dispatch_fenced');
  for (const id of [imageId, videoId, unfinishedId]) jobs.get(id)!.updatedAt = Date.now() - 60 * 60_000 - 1;
  await cleanOldJobs();
  assert.equal(jobs.has(imageId), false);
  assert.equal(jobs.has(videoId), false);
  assert.equal(jobs.has(unfinishedId), false);
  const beforeScopeCheck = calls.length;
  assert.equal((await progress(unfinishedId, 'resume', 'different-project')).status, 'not_found');
  assert.equal(calls.length, beforeScopeCheck);
  const evictedPending = await progress(unfinishedId, 'status');
  unfinishedState = 'generated';
  const resumed = await progress(unfinishedId, 'resume');
  const fallback = await progress(imageId, 'status');
  assert.equal(fallback.status, 'succeeded');
  assert.equal(fallback.projectId, projectId);
  assert.equal(fallback.receiptState, 'completed');
  assert.equal(fallback.result.path, readReceipt(imageId)?.resultSnapshot?.source);
  assert.deepEqual(await readFile(join(uploads, fallback.result.path.split('/').at(-1))), png);
  assert.equal((await progress(videoId, 'status')).result.durationSeconds, 1);
  assert.equal((await progress(imageId, 'status', 'different-project')).status, 'not_found');
  assert.equal((await post('video', { ...videoRequest, projectId: 'different-project' })).status, 400);
  assert.equal((await post('video', videoRequest)).status, 202);
  assert.equal(jobs.has(videoId), false);
  assert.equal(dispatches.length, 2, 'duplicate after eviction must not dispatch');
  console.log(`eviction: ${fallback.operationId} receipt=${fallback.receiptState}, projectId=${fallback.projectId}; image/video artifacts survive; zero real Flow credits`);
  const imagePath = join(uploads, fallback.result.path.split('/').at(-1));
  await rm(imagePath);
  const missing = await progress(imageId, 'status');
  console.log(`unfinished video: restored=${pending.status}, evicted=${evictedPending.status}, resume=${resumed.status}, resubmits=${dispatches.length - 2}`);
  console.log(`missing evicted PNG: status=${missing.status}, code=${missing.code}, result=${Boolean(missing.result)}`);
  assert.deepEqual(
    [pending.status, evictedPending.status, resumed.status, missing.status],
    ['running', 'running', 'succeeded', 'failed'],
  );
  assert.equal(pending.retryClass, 'restart-recoverable');
  assert.equal(evictedPending.receiptState, 'dispatch_fenced');
  assert.equal(readReceipt(unfinishedId)?.state, 'completed');
  assert.equal(resumed.result.durationSeconds, 1);
  assert.deepEqual(calls.filter(([, , id]) => id === 'unfinished-media-id').slice(-2).map(([, action]) => action), ['media', 'download']);
  assert.equal(missing.code, 'gflow_artifact_unavailable');
  assert.match(missing.error, /download/i);
  assert.equal(missing.result, undefined);
  await writeFile(imagePath, Buffer.from('not a PNG'));
  assert.equal((await progress(imageId, 'status')).status, 'failed');
} finally {
  unblockImage?.();
  if (http.listening) await new Promise<void>((resolve) => { http.close(() => resolve()); });
  storage.closeSqliteProjectStore();
  if (oldStrict === undefined) delete process.env.GFLOW_STRICT_ZERO_SPEND;
  else process.env.GFLOW_STRICT_ZERO_SPEND = oldStrict;
  if (oldCap === undefined) delete process.env.GFLOW_MAX_CREDITS;
  else process.env.GFLOW_MAX_CREDITS = oldCap;
  if (oldProfile === undefined) delete process.env.OPENCHATCUT_DEV_PROFILE_ID;
  else process.env.OPENCHATCUT_DEV_PROFILE_ID = oldProfile;
  if (oldDataDir === undefined) delete process.env.OPENCHATCUT_DATA_DIR;
  else process.env.OPENCHATCUT_DATA_DIR = oldDataDir;
  restoreHome();
  await rm(home, { recursive: true, force: true });
}
