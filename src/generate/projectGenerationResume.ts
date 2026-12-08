import { listOpenJobs } from '../persist/jobRegistryStore';
import { importCompletedGenerationAssets, pollProjectGenerationJobs, type GenerationImportTarget } from './projectImport';

/** Coalesce bursts while retaining one wake for work arriving during a pass. */
export function createGenerationResumeWake(run: () => Promise<void>) {
  let flight: Promise<void> | undefined;
  let pending = false;
  let stopped = false;
  return {
    wake() {
      if (stopped) return Promise.resolve();
      pending = true;
      flight ??= Promise.resolve().then(async () => {
        try {
          while (pending && !stopped) {
            pending = false;
            try { await run(); }
            catch (error) { console.warn('Generation reconciliation failed; will retry', error); }
          }
        } finally {
          flight = undefined;
        }
      });
      return flight;
    },
    stop() { stopped = true; },
  };
}

/** One bounded check; known operation IDs also find SQLite receipts after eviction. */
export async function reconcileProjectGenerationJobs(projectId: string, target: GenerationImportTarget): Promise<void> {
  const jobs = (await listOpenJobs(projectId)).filter(job => job.kind === 'generation');
  const jobIds: string[] = [];
  let resume = false;
  for (const job of jobs) {
    if (!target.isCurrent()) return;
    if (job.status === 'succeeded' && job.resultSnapshots?.length) {
      await importCompletedGenerationAssets(projectId, {
        jobId: job.jobId, operationId: job.operationId, projectId: job.resultProjectId,
        status: 'succeeded', provider: job.provider, results: job.resultSnapshots,
      }, target);
    } else {
      jobIds.push(job.jobId);
      resume ||= job.retryClass === 'download-retryable' || job.retryClass === 'provider-retryable'
        || job.retryClass === 'restart-recoverable';
    }
  }
  if (jobIds.length && target.isCurrent()) {
    await pollProjectGenerationJobs(projectId, { action: resume ? 'resume' : 'status', jobIds }, target);
  }
}
