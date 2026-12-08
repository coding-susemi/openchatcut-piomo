import { enqueueVisualAnalysis } from '../agent/progress/visual-analysis-jobs';
import type { EditorCommands } from '../editor/store';
import type { MediaAsset, TimelineState } from '../editor/types';
import { applyGenerationJobReports, cacheMediaFromUrl, listTrackedJobs } from '../persist/jobRegistryStore';
import { mediaAssetFromGenerationResult, trackGenerationProgress, type GenerationJobReport, type TrackGenerationProgressArgs } from './progress';

export interface GenerationImportTarget {
  commands: Pick<EditorCommands, 'addAsset'>;
  getState: () => TimelineState;
  isCurrent: () => boolean;
  ensureSaved: () => Promise<boolean>;
}

const inflight = new Map<string, Promise<unknown>>();
// React exposes the new pool on the next render, not necessarily before another
// poll completes. Bridge that gap per mounted editor, without masking a reload.
const staged = new WeakMap<EditorCommands['addAsset'], Map<string, Set<string>>>();

export async function importCompletedGenerationAssets(
  callerProjectId: string, report: GenerationJobReport, target: GenerationImportTarget,
): Promise<{ assets: MediaAsset[]; receipt: GenerationJobReport }> {
  const assets: MediaAsset[] = [];
  const result = { assets, receipt: report };
  if (!callerProjectId || report.projectId !== callerProjectId || report.status !== 'succeeded') return result;
  const operationId = report.operationId ?? report.jobId;
  if (!operationId) return result;
  const key = JSON.stringify([callerProjectId, operationId]);
  const run = (inflight.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    if (!target.isCurrent()) return result;
    const jobs = await listTrackedJobs(callerProjectId);
    if (jobs.some(job => job.operationId === operationId && job.resultIngestedAt !== undefined)) return result;
    if (!target.isCurrent() || !await target.ensureSaved() || !target.isCurrent()) return result;

    const state = target.getState();
    const existing = new Set((state.assets ?? []).map(asset => asset.id));
    const results = report.results?.length ? report.results : report.result ? [report.result] : [];
    const entries = staged.get(target.commands.addAsset) ?? new Map<string, Set<string>>();
    staged.set(target.commands.addAsset, entries);
    for (const [operation, dispatched] of entries) {
      if ([...dispatched].every(id => existing.has(id))) entries.delete(operation);
    }
    const dispatched = entries.get(key) ?? new Set<string>();
    for (const entry of results) {
      const asset = mediaAssetFromGenerationResult(entry, state.fps);
      if (!asset || existing.has(asset.id) || dispatched.has(asset.id)) continue;
      target.commands.addAsset(asset);
      dispatched.add(asset.id);
      entries.set(key, dispatched);
      assets.push(asset);
      if (asset.kind !== 'audio') enqueueVisualAnalysis(asset);
      void cacheMediaFromUrl(asset.src, asset.name);
    }
    return result;
  });
  inflight.set(key, run);
  try {
    return await run;
  } finally {
    if (inflight.get(key) === run) inflight.delete(key);
  }
}

/** Both editor reconciliation and Agent progress go through project-scoped admission. */
export async function pollProjectGenerationJobs(
  projectId: string,
  args: Omit<TrackGenerationProgressArgs, 'projectId'>,
  target: GenerationImportTarget | Pick<GenerationImportTarget, 'getState'>,
) {
  const result = await trackGenerationProgress({ ...args, projectId }, target.getState());
  await applyGenerationJobReports(projectId, result.reports);
  const assets: MediaAsset[] = [];
  if (args.action !== 'params' && 'commands' in target) {
    for (const report of result.reports) {
      assets.push(...(await importCompletedGenerationAssets(projectId, report, target)).assets);
    }
  }
  return { reports: result.reports, assets };
}
