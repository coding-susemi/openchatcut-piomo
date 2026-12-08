import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { join, relative } from 'node:path';
import sharp from 'sharp';
import type { ViteDevServer } from 'vite';
import { isolateVerifyHome } from '../../shared/verify-home';
import type { AgentContext } from '../agent/context';
import { getVisualAnalysisJob, waitForVisualAnalysisJobs } from '../agent/progress/visual-analysis-jobs';
import { executeGenerateCommand } from '../agent/tools/generate-tool-handlers';
import { execGenerateTool, resetGenerationIdempotencyMemory } from '../agent/tools/generate-tools';
import type { MediaAsset, TimelineState } from '../editor/types';
import { importCompletedGenerationAssets, pollProjectGenerationJobs, type GenerationImportTarget } from '../generate/projectImport';
import { createGenerationResumeWake, reconcileProjectGenerationJobs } from '../generate/projectGenerationResume';
import {
  acknowledgeIngestedGenerationResults, applyGenerationJobReports, listOpenJobs,
  listTrackedJobs, patchTrackedJob, registerTrackedJob, resetJobRegistryMemory, resumeOpenGenerationJobs,
  subscribeTrackedJobs,
} from '../persist/jobRegistryStore';

const blocked = Promise.withResolvers<void>();
const entered = Promise.withResolvers<void>();
let passes = 0;
let active = 0;
let peak = 0;
const coalescer = createGenerationResumeWake(async () => {
  peak = Math.max(peak, ++active);
  if (++passes === 1) { entered.resolve(); await blocked.promise; }
  --active;
});
const first = coalescer.wake();
await entered.promise;
for (let n = 0; n < 100; ++n) assert.equal(coalescer.wake(), first);
blocked.resolve();
await first;
assert.equal(peak, 1);
assert.equal(passes, 2);
coalescer.stop();
await coalescer.wake();
assert.equal(passes, 2);
console.log('PASS 100 rapid wake-ups: max active=1, passes=2, stop cancels later wake');

function makeTarget() {
  const writes: MediaAsset[] = [];
  const items = [{ id: 'unchanged-timeline-item' }];
  const state = { fps: 30, assets: [], items } as unknown as TimelineState;
  let ready = true;
  let saved = true;
  let generationSaves = 0;
  const commands = {
    addAsset: (asset: MediaAsset) => { writes.push(asset); },
    addMediaItem: () => assert.fail('generation import may not write the timeline'),
  };
  const target: GenerationImportTarget = {
    commands, getState: () => state, isCurrent: () => ready,
    ensureSaved: async () => { generationSaves++; return saved; },
  };
  return { target, writes, state, setReady: (value: boolean) => { ready = value; },
    setSaved: (value: boolean) => { saved = value; }, gateCalls: () => generationSaves };
}

const home = await mkdtemp(join(process.cwd(), '.task10-receipt-'));
const restoreHome = isolateVerifyHome(home);
const nativeFetch = globalThis.fetch;
process.env.OPENCHATCUT_DEV_PROFILE_ID = randomUUID();
process.env.OPENCHATCUT_DATA_DIR = home;
process.env.OPENCHATCUT_GENERATION_JOB_STORE = join(home, 'jobs.json');
process.env.GFLOW_STRICT_ZERO_SPEND = '1';
let progress: RequestListener | undefined;
const http = createServer((req, res) => progress?.(req, res));
let closeStore: (() => void) | undefined;
const projectA = 'fixture-A';
const projectB = 'fixture-B';
const operationId = 'fixture-receipt-aged';
const args = { target: 'generation', action: 'status', jobIds: operationId };
const agedAt = Date.now() - 92 * 60_000;
const legacyOperationId = 'fixture-legacy-unscoped';
const legacyReport = {
  jobId: legacyOperationId, status: 'succeeded' as const, provider: 'fal',
  result: { assetId: legacyOperationId, kind: 'image' as const, path: '/media/uploads/fixture.png', name: 'Legacy image', durationSeconds: 3 },
};
const now = Date.now;
const agentPoll = (projectId: string, generationImportTarget: GenerationImportTarget) =>
  executeGenerateCommand('track_progress', args, { getProjectId: () => projectId,
    getState: generationImportTarget.getState, generationImportTarget } as AgentContext) as Promise<{
      reports: { status: string; receiptState?: string }[]; addedAssets: unknown[];
    }>;
try {
  resetJobRegistryMemory();
  const storage = await import('../../server/storage/sqlite-store');
  closeStore = storage.closeSqliteProjectStore;
  assert.ok(!relative(home, storage.storePath()).startsWith('..'));
  await storage.initializeSqliteProjectStore();
  const { uploadDir } = await import('../../server/media-dir');
  const uploads = uploadDir();
  assert.ok(!relative(home, uploads).startsWith('..'));
  const { cleanOldJobs, jobs } = await import('../../server/plugins/generation-job-store');
  const { claimReceipt, fenceReceipt, recordOutcome, readReceipt } = await import('../../server/gflow/receipt-store');
  const { generationProgressPlugin } = await import('../../server/plugins/generation-jobs');
  const install = generationProgressPlugin().configureServer;
  assert.equal(typeof install, 'function');
  if (typeof install !== 'function') throw new Error('Progress middleware unavailable');
  await install.call({} as never, {
    middlewares: { use: (_path: string, handler: RequestListener) => { progress = handler; } },
    config: { logger: { error: (message: string) => { throw new Error(message); } } },
  } as unknown as ViteDevServer);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  let receiptPolls = 0;
  let wrongScopePolls = 0;
  let gflowImageCalls = 0;
  let gflowVideoCalls = 0;
  let syntheticReport: Record<string, unknown> | null = null;
  globalThis.fetch = async (input, init) => {
    if (input === '/generate/progress') {
      const body = JSON.parse(String(init?.body)) as { projectId: string; jobIds: string[] };
      if (syntheticReport && body.jobIds.includes(String(syntheticReport.jobId))) {
        return Response.json({ reports: [syntheticReport] });
      }
      if (body.jobIds.includes(legacyOperationId)) return Response.json({ reports: [legacyReport] });
      receiptPolls++;
      if (body.projectId === projectB) wrongScopePolls++;
      return nativeFetch(`http://127.0.0.1:${address.port}${input}`, init);
    }
    if (input === '/generate/image') {
      gflowImageCalls++;
      const body = JSON.parse(String(init?.body)) as { operationId: string };
      return Response.json({ operationId: body.operationId, jobId: body.operationId, status: 'queued' }, { status: 202 });
    }
    if (input === '/generate/video') {
      gflowVideoCalls++;
      const body = JSON.parse(String(init?.body)) as { operationId: string };
      return Response.json({
        operationId: body.operationId, jobId: body.operationId, status: 'queued', provider: 'gflow', acceptedAt: Date.now(),
      }, { status: 202 });
    }
    if (input === '/media/uploads/fixture.png') return new Response(null, { status: 206, headers: { 'Content-Type': 'image/png' } });
    return assert.fail(`Unexpected network/paid request: ${String(input)}`);
  };

  Date.now = () => agedAt;
  try {
    await registerTrackedJob({ projectId: projectA, operationId, jobId: operationId, status: 'submitting', provider: 'gflow' });
    assert.ok(claimReceipt({ projectId: projectA, operationId, kind: 'image', fingerprint: 'fixture' }, 0));
    fenceReceipt(operationId, 'fixture');
    const content = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer();
    await mkdir(uploads, { recursive: true });
    await writeFile(join(uploads, 'fixture.png'), content);
    recordOutcome(operationId, { state: 'completed', resultSnapshot: {
      kind: 'image', source: '/media/uploads/fixture.png', bytes: content.length,
    } }, 'fixture');
  } finally { Date.now = now; }
  cleanOldJobs();
  // The fixture never persisted a server job, so only the SQLite receipt can
  // answer a late reopen, just as after a restart with an evicted job.
  assert.equal(jobs.has(operationId), false);
  assert.equal(readReceipt(operationId)?.state, 'completed');
  assert.ok(Date.now() - (await listOpenJobs(projectA))[0]!.createdAt > 60 * 60_000);
  await applyGenerationJobReports(projectA, [{ jobId: operationId, status: 'not_found' }]);
  assert.equal((await listOpenJobs(projectA))[0]?.status, 'submitting', 'an uncertain reservation survives an old missing response');

  const report = {
    jobId: operationId, operationId, projectId: projectA, status: 'succeeded' as const,
    result: { assetId: operationId, kind: 'image' as const, path: '/media/uploads/fixture.png', name: 'Gflow image', durationSeconds: 3 },
  };
  const oldA = makeTarget();
  const preSwitch = Promise.withResolvers<void>();
  const beforeGate = Promise.withResolvers<void>();
  oldA.target.ensureSaved = async () => { beforeGate.resolve(); await preSwitch.promise; return true; };
  const oldPoll = importCompletedGenerationAssets(projectA, report, oldA.target);
  await beforeGate.promise;
  oldA.setReady(false);
  const b = makeTarget();
  const wrong = await agentPoll(projectB, b.target);
  preSwitch.resolve();
  assert.deepEqual((await oldPoll).assets, []);
  assert.deepEqual(wrong.reports.map(r => r.status), ['not_found']);
  assert.deepEqual(wrong.addedAssets, []);
  assert.equal(b.writes.length, 0);
  assert.equal(oldA.writes.length, 0);
  assert.deepEqual(await listTrackedJobs(projectB), []);
  assert.equal(wrongScopePolls, 1);

  const lateA = makeTarget();
  lateA.setSaved(false);
  assert.deepEqual((await importCompletedGenerationAssets(projectA, report, lateA.target)).assets, []);
  assert.equal(lateA.gateCalls(), 1);
  assert.deepEqual((await importCompletedGenerationAssets(projectB, report, b.target)).assets, []);
  assert.deepEqual((await importCompletedGenerationAssets(projectB, { ...report, projectId: undefined }, b.target)).assets, []);
  await applyGenerationJobReports(projectB, [report]);
  assert.deepEqual(await listTrackedJobs(projectB), []);
  assert.equal(b.gateCalls(), 0);
  assert.equal(lateA.writes.length, 0);
  console.log('PASS A→B: old A save race canceled; B poll=not_found, B asset/job writes=0; unsaved A imports=0');

  await registerTrackedJob({ projectId: projectB, jobId: legacyOperationId, status: 'queued', provider: 'fal' });
  const initialLegacy = await pollProjectGenerationJobs(projectB, { action: 'status', jobIds: [legacyOperationId] }, b.target);
  assert.equal(initialLegacy.assets.length, 0);
  assert.equal(b.writes.length, 0, 'initial unscoped poll must not import');
  assert.equal((await listTrackedJobs(projectB))[0]?.resultSnapshots?.[0]?.assetId, legacyOperationId,
    'the regression must exercise a stored snapshot, not just the fetch guard');
  await reconcileProjectGenerationJobs(projectB, b.target);
  assert.equal(b.writes.length, 0, 'stored legacy snapshot without report ownership must not import');
  const alternateWrites: MediaAsset[] = [];
  await resumeOpenGenerationJobs(projectB, {
    getState: b.target.getState, onAsset: asset => alternateWrites.push(asset), timeoutSeconds: 1,
  });
  assert.equal(alternateWrites.length, 0, 'legacy registry replay must also enforce ownership');
  assert.equal(getVisualAnalysisJob(legacyOperationId), undefined);

  for (const [jobId, resultProjectId] of [['gflow-unscoped', undefined], ['gflow-foreign', projectA]] as const) {
    await registerTrackedJob({ projectId: projectB, jobId, status: 'succeeded', provider: 'gflow' });
    await patchTrackedJob(projectB, jobId, { resultAssetId: jobId, resultProjectId });
  }
  const savedAssets = [legacyOperationId, 'gflow-unscoped', 'gflow-foreign'].map(id => ({ id }));
  let acknowledgmentWrites = 0;
  const unsubscribe = subscribeTrackedJobs(projectB, () => { acknowledgmentWrites++; });
  try {
    await Promise.all([
      acknowledgeIngestedGenerationResults(projectB, savedAssets),
      acknowledgeIngestedGenerationResults(projectB, savedAssets),
    ]);
  } finally {
    unsubscribe();
  }
  assert.ok((await listTrackedJobs(projectB)).find(job => job.jobId === legacyOperationId)?.resultIngestedAt,
    'a saved legacy asset must be acknowledged even without result ownership metadata');
  assert.deepEqual((await listOpenJobs(projectB)).map(job => job.jobId).sort(), ['gflow-foreign', 'gflow-unscoped'],
    'matching saved asset IDs cannot acknowledge gflow results with foreign or missing ownership');
  assert.equal(acknowledgmentWrites, 1, 'concurrent acknowledgment must write just once');
  console.log('PASS unscoped legacy replay imports nothing; acknowledgment writes once and rejects unowned gflow results');

  const ownedResult = makeTarget();
  const ownedAssetId = 'fixture-owned-scoped';
  await applyGenerationJobReports(projectB, [{
    ...legacyReport, jobId: ownedAssetId, projectId: projectB,
    result: { ...legacyReport.result, assetId: ownedAssetId },
  }]);
  await reconcileProjectGenerationJobs(projectB, ownedResult.target);
  assert.equal(ownedResult.writes.length, 1, 'an explicitly scoped stored report still imports');
  assert.ok(getVisualAnalysisJob(ownedAssetId), 'editor image import must enqueue visual analysis');
  await waitForVisualAnalysisJobs([ownedAssetId], 1_000);
  const analysis = getVisualAnalysisJob(ownedAssetId);
  assert.equal(analysis?.status, 'succeeded');
  assert.equal(analysis.sampleCount, 1);
  console.log('PASS explicitly scoped editor snapshot: addAsset=1, visual-analysis status=succeeded, sampleCount=1');

  lateA.setSaved(true);
  const callsBeforeReopen = receiptPolls;
  const [, agent] = await Promise.all([
    reconcileProjectGenerationJobs(projectA, lateA.target),
    agentPoll(projectA, lateA.target),
  ]);
  assert.equal(agent.reports[0]?.receiptState, 'completed');
  assert.equal(receiptPolls - callsBeforeReopen, 2, 'both cold Agent and Editor polls must use the SQLite fallback');
  assert.equal(lateA.writes.length, 1, 'both imports see a stale React render but only one may dispatch');
  assert.equal(lateA.writes[0]?.id, operationId);
  assert.equal(lateA.writes[0]?.durationInFrames, 90);
  assert.deepEqual(lateA.state.items, [{ id: 'unchanged-timeline-item' }]);
  assert.equal((await listOpenJobs(projectA)).length, 1, 'pool dispatch is not proof of save');
  await acknowledgeIngestedGenerationResults(projectA, []); // a pre-import snapshot cannot acknowledge it
  assert.equal((await listOpenJobs(projectA)).length, 1);
  await acknowledgeIngestedGenerationResults(projectA, lateA.writes);
  const [completed] = await listTrackedJobs(projectA);
  assert.equal(completed?.status, 'succeeded');
  assert.ok(completed?.resultIngestedAt);
  assert.equal((await listOpenJobs(projectA)).length, 0);
  const reopened = makeTarget();
  assert.deepEqual((await agentPoll(projectA, reopened.target)).addedAssets, []);
  assert.equal(reopened.writes.length, 0);
  assert.ok(await readFile(join(uploads, 'fixture.png')));
  console.log('PASS SQLite-only receipt after 92 min; concurrent Agent+Editor addAsset=1, timeline writes=0');
  console.log('PASS one completed activity row; no ingestion acknowledgement before saved asset snapshot; replay writes=0; paid POSTs=0');

  // ── todo 11: queued gflow image durability, ignored timeline flag, spend-gated rerun ──
  resetGenerationIdempotencyMemory();
  const contextFor = (projectId: string, target: GenerationImportTarget) => ({
    commands: target.commands, getState: target.getState,
    getProjectId: () => projectId, generationImportTarget: target,
  }) as unknown as AgentContext;
  const gflowAgent = makeTarget();
  const gflowCtx = contextFor(projectA, gflowAgent.target);
  const imageArgs = {
    model: 'gflow', gflowModel: 'nano2', prompt: 'wide still', name: 'Gflow still',
    aspectRatio: '9:16', addToTimeline: true,
  };
  const imagePostsBefore = gflowImageCalls;
  const imageSubmission = await execGenerateTool('submit_image', imageArgs, gflowCtx) as {
    operationId: string; jobId: string; status: string; addedTo: string; timelineSkipped?: string;
  };
  assert.equal(imageSubmission.status, 'queued');
  assert.equal(imageSubmission.addedTo, 'media-pool');
  assert.ok(imageSubmission.timelineSkipped, 'addToTimeline:true is reported as ignored, not silently obeyed');
  assert.equal(gflowImageCalls - imagePostsBefore, 1, 'one queued gflow image POST');
  assert.equal(gflowAgent.writes.length, 0, 'a queued image adds no asset before completion');
  assert.deepEqual(gflowAgent.state.items, [{ id: 'unchanged-timeline-item' }], 'gflow image never writes the timeline');
  const trackedImage = (await listTrackedJobs(projectA))
    .find(job => job.operationId === imageSubmission.operationId);
  assert.equal(trackedImage?.toolName, 'submit_image');
  assert.equal(trackedImage?.model, 'gflow');
  assert.equal(trackedImage?.submitArgs?.model, 'gflow');
  assert.equal(trackedImage?.submitArgs?.addToTimeline, undefined,
    'timeline intent is not persisted into the rerun snapshot');

  const duplicateImage = await execGenerateTool('submit_image', imageArgs, gflowCtx) as { code?: string };
  assert.equal(duplicateImage.code, 'duplicate_submission');
  assert.equal(gflowImageCalls - imagePostsBefore, 1, 'duplicate gflow image is rejected before the CLI/route');

  const unconfirmedImage = await executeGenerateCommand(
    'rerun_generation', { jobId: imageSubmission.operationId }, gflowCtx,
  ) as { code?: string; error?: string };
  assert.equal(unconfirmedImage.code, 'confirm_spend_required');
  assert.match(String(unconfirmedImage.error), /confirmSpend/);
  assert.equal(gflowImageCalls - imagePostsBefore, 1, 'unconfirmed gflow image rerun makes 0 CLI calls');

  const confirmedImage = await executeGenerateCommand(
    'rerun_generation', { jobId: imageSubmission.operationId, confirmSpend: true }, gflowCtx,
  ) as { status?: string; rerunOf?: string };
  assert.equal(confirmedImage.status, 'queued');
  assert.equal(confirmedImage.rerunOf, imageSubmission.operationId);
  assert.equal(gflowImageCalls - imagePostsBefore, 2, 'confirmed gflow image rerun posts exactly once');

  // addToTimeline must not split the idempotency key: true then false is one paid op.
  resetGenerationIdempotencyMemory();
  const sequenceProject = 'fixture-gflow-add-timeline';
  const sequenceTarget = makeTarget();
  const sequenceCtx = contextFor(sequenceProject, sequenceTarget.target);
  const sequenceArgs = {
    model: 'gflow', gflowModel: 'nano2', prompt: 'same still', name: 'Same still', aspectRatio: '16:9',
  };
  const sequencePostsBefore = gflowImageCalls;
  const withTimeline = await execGenerateTool(
    'submit_image', { ...sequenceArgs, addToTimeline: true }, sequenceCtx,
  ) as { status?: string; addedTo?: string; timelineSkipped?: string };
  const withoutTimeline = await execGenerateTool(
    'submit_image', { ...sequenceArgs, addToTimeline: false }, sequenceCtx,
  ) as { code?: string };
  assert.equal(withTimeline.status, 'queued');
  assert.equal(withTimeline.addedTo, 'media-pool');
  assert.ok(withTimeline.timelineSkipped);
  assert.equal(withoutTimeline.code, 'duplicate_submission',
    'addToTimeline true vs false must share one gflow image idempotency key');
  assert.equal(gflowImageCalls - sequencePostsBefore, 1,
    'the true-vs-false sequence makes exactly one generation POST');
  assert.equal(sequenceTarget.writes.length, 0, 'queued gflow image adds no asset yet');
  assert.deepEqual(sequenceTarget.state.items, [{ id: 'unchanged-timeline-item' }],
    'the ignored addToTimeline flag never mutates the timeline');
  assert.equal((await listTrackedJobs(sequenceProject)).length, 1, 'one queued operation, not two');
  console.log('PASS addToTimeline true→false normalization: one operation, one POST, zero timeline writes');

  const invalidProject = 'fixture-gflow-invalid';
  const invalidCtx = contextFor(invalidProject, makeTarget().target);
  const videoPostsBefore = gflowVideoCalls;
  const missingCredits = await execGenerateTool('submit_video', {
    model: 'gflow', gflowModel: 'omni-1.2-flash', prompt: 'drift', durationSeconds: 8, ratio: '16:9',
  }, invalidCtx) as { error?: string };
  assert.match(String(missingCredits.error), /maxCredits/);
  assert.equal(gflowVideoCalls - videoPostsBefore, 0, 'missing maxCredits fails before any CLI call');
  assert.deepEqual(await listOpenJobs(invalidProject), [],
    'invalid gflow input creates no submitting job row');
  console.log('PASS missing maxCredits via execGenerateTool: 0 POSTs, 0 open jobs');

  await registerTrackedJob({
    projectId: projectA, operationId: 'fixture-gflow-video', jobId: 'fixture-gflow-video',
    status: 'queued', toolName: 'submit_video', model: 'gflow',
    submitArgs: {
      model: 'gflow', gflowModel: 'veo-lite', prompt: 'drift', durationSeconds: 8, ratio: '9:16', maxCredits: 10,
    },
  });
  const unconfirmedVideo = await executeGenerateCommand(
    'rerun_generation', { jobId: 'fixture-gflow-video' }, gflowCtx,
  ) as { code?: string };
  assert.equal(unconfirmedVideo.code, 'confirm_spend_required');
  assert.equal(gflowVideoCalls - videoPostsBefore, 0, 'unconfirmed gflow video rerun makes 0 CLI calls');
  console.log('PASS Agent gflow image queued once; addToTimeline ignored; missing maxCredits and unconfirmed reruns=0 CLI calls');

  // Server-originated report without projectId: Project B must still import 0.
  syntheticReport = {
    jobId: imageSubmission.operationId, operationId: imageSubmission.operationId, status: 'succeeded',
    result: { assetId: 'gflow-agent-asset', kind: 'image', path: '/media/uploads/fixture.png', name: 'Gflow agent image', durationSeconds: 3 },
  };
  const bJobsBefore = (await listTrackedJobs(projectB)).length;
  const crossB = makeTarget();
  const crossPoll = await executeGenerateCommand('track_progress', {
    action: 'status', target: 'generation', jobIds: imageSubmission.operationId,
  }, contextFor(projectB, crossB.target)) as { addedAssets: unknown[] };
  assert.deepEqual(crossPoll.addedAssets, []);
  assert.equal(crossB.writes.length, 0, "Agent track_progress from Project B imports 0 of A's gflow results");
  assert.equal((await listTrackedJobs(projectB)).length, bJobsBefore, 'Project B gains no job row for A\'s operation');

  // Same originating project: Agent + Editor share the import mutex → exactly one asset.
  syntheticReport = { ...syntheticReport, projectId: projectA };
  const concurrentA = makeTarget();
  const [agentPollResult, editorPollResult] = await Promise.all([
    executeGenerateCommand('track_progress', {
      action: 'status', target: 'generation', jobIds: imageSubmission.operationId,
    }, contextFor(projectA, concurrentA.target)) as Promise<{ addedAssets: unknown[] }>,
    pollProjectGenerationJobs(projectA, { action: 'status', jobIds: [imageSubmission.operationId] }, concurrentA.target),
  ]);
  assert.equal(concurrentA.writes.length, 1, 'concurrent Agent+Editor polling in A adds exactly 1 asset');
  assert.deepEqual(concurrentA.state.items, [{ id: 'unchanged-timeline-item' }], 'generation import never writes the timeline');
  assert.equal(agentPollResult.addedAssets.length + editorPollResult.assets.length, 1,
    'both pollers report the single shared import');
  await waitForVisualAnalysisJobs(['gflow-agent-asset'], 1_000);
  syntheticReport = null;
  console.log('PASS Agent B poll of A job=0 assets; concurrent Agent+Editor A poll=1 asset; timeline writes=0');
} finally {
  Date.now = now;
  globalThis.fetch = nativeFetch;
  if (http.listening) await new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); });
  closeStore?.();
  restoreHome();
  await rm(home, { recursive: true, force: true });
}
