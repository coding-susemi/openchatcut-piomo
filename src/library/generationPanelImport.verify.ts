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
import type { MediaAsset, TimelineState } from '../editor/types';
import { importCompletedGenerationAssets, pollProjectGenerationJobs, type GenerationImportTarget } from '../generate/projectImport';
import { createGenerationResumeWake, reconcileProjectGenerationJobs } from '../generate/projectGenerationResume';
import {
  acknowledgeIngestedGenerationResults, applyGenerationJobReports, listOpenJobs,
  listTrackedJobs, registerTrackedJob, resetJobRegistryMemory, resumeOpenGenerationJobs,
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
  globalThis.fetch = async (input, init) => {
    if (input === '/generate/progress') {
      const body = JSON.parse(String(init?.body)) as { projectId: string; jobIds: string[] };
      if (body.jobIds.includes(legacyOperationId)) return Response.json({ reports: [legacyReport] });
      receiptPolls++;
      if (body.projectId === projectB) wrongScopePolls++;
      return nativeFetch(`http://127.0.0.1:${address.port}${input}`, init);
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
  // Even a coincidental existing ID in a saved pool must not acknowledge the unverified result.
  await acknowledgeIngestedGenerationResults(projectB, [{ id: legacyOperationId }]);
  assert.equal((await listTrackedJobs(projectB))[0]?.resultIngestedAt, undefined);
  assert.equal(getVisualAnalysisJob(legacyOperationId), undefined);
  console.log('PASS legacy no-projectId initial poll=0 assets, editor replay=0 assets, registry replay=0 assets, no acknowledgement');

  const ownedResult = makeTarget();
  await applyGenerationJobReports(projectB, [{ ...legacyReport, projectId: projectB }]);
  await reconcileProjectGenerationJobs(projectB, ownedResult.target);
  assert.equal(ownedResult.writes.length, 1, 'an explicitly scoped stored report still imports');
  assert.ok(getVisualAnalysisJob(legacyOperationId), 'editor image import must enqueue visual analysis');
  await waitForVisualAnalysisJobs([legacyOperationId], 1_000);
  const analysis = getVisualAnalysisJob(legacyOperationId);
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
} finally {
  Date.now = now;
  globalThis.fetch = nativeFetch;
  if (http.listening) await new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); });
  closeStore?.();
  restoreHome();
  await rm(home, { recursive: true, force: true });
}
