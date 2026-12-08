import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { readReceipt } from '../gflow/receipt-store.ts';
import { gflowArtifactUnavailable, gflowReceiptFailure, gflowReceiptResult, recoverGflowReceipt } from './gflow-generation.ts';
import { AWAITING_GFLOW_PROVIDER, TERMINAL, isGflowAwaitingProvider } from './generation-job-types.ts';
import type { GenerationJob } from './generation-job-types.ts';
import { jobs } from './generation-job-store.ts';
import {
  initializeGenerationJobs,
  resumeGenerationJobDownload,
  resumeRestoredJobs,
} from './generation-job-lifecycle.ts';

export {
  IncompleteGenerationResultError,
  generationResultCheckpoint,
  mergeGenerationResultUrls,
  requireGenerationResultUrls,
  setGenerationResultUrlAt,
} from './generation-job-types.ts';
export type {
  GenerationAcceptance,
  GenerationCleanupPolicy,
  GenerationCleanupPolicyHandler,
  GenerationJobOptions,
  GenerationJobProgress,
  GenerationJobResumer,
  GenerationJobSnapshot,
  GenerationJobStatus,
  GenerationJobSubmission,
  GenerationJobTask,
  GenerationOperationTimestamps,
  GenerationResult,
  GenerationResultCheckpoint,
  GenerationRetentionGuard,
  GenerationRetryClass,
  RegisterGenerationDownload,
  RegisterGenerationProviderTask,
  UpdateGenerationJob,
} from './generation-job-types.ts';
export {
  registerGenerationCleanupPolicy,
  registerGenerationJobResumer,
  registerGenerationRetentionGuard,
} from './generation-job-store.ts';
export {
  createGenerationJob,
  deleteGenerationJob,
  getGenerationJobSnapshot,
  initializeGenerationJobs,
  resumeGenerationJobDownload,
  waitForGenerationAcceptance,
} from './generation-job-lifecycle.ts';

interface ProgressRequest {
  action?: 'params' | 'status' | 'wait' | 'resume';
  target?: string;
  jobIds?: string[] | string;
  timeoutSeconds?: number;
  projectId?: string;
}

async function readJson(req: IncomingMessage): Promise<ProgressRequest> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > 100_000) throw new Error('request body too large');
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProgressRequest;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function parseJobIds(value: ProgressRequest['jobIds']): string[] {
  if (value !== undefined && typeof value !== 'string' && !Array.isArray(value)) throw new Error('invalid jobIds');
  const ids = Array.isArray(value) ? value : (value ?? '').split(',');
  if (ids.some((id) => typeof id !== 'string')) throw new Error('invalid jobIds');
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

function report(job: GenerationJob, action: ProgressRequest['action']) {
  return {
    jobId: job.id,
    operationId: job.id,
    projectId: job.params.projectId,
    status: job.status,
    progress: job.progress,
    phase: job.phase,
    processedFrames: job.processedFrames,
    totalFrames: job.totalFrames,
    label: job.label,
    toolName: job.toolName,
    submitArgsVersion: job.submitArgs ? 1 : undefined,
    submitArgs: job.submitArgs,
    provider: job.provider,
    providerTaskId: job.providerTaskId,
    sourceRevisions: job.sourceRevisions,
    resultUrls: job.resultUrls,
    expectedResultCount: job.expectedResultCount,
    retryClass: job.retryClass,
    timestamps: job.timestamps,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(action === 'params' ? { params: job.params } : {}),
    ...(job.result ? { result: job.result } : {}),
    ...(job.results && job.results.length > 1 ? { results: job.results } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.code ? { code: job.code } : {}),
    ...(job.retryable !== undefined ? { retryable: job.retryable } : {}),
    ...(job.pendingDownloadUrl ? { pendingDownloadUrl: job.pendingDownloadUrl } : {}),
  };
}

function visibleJob(jobId: string, projectId?: string) {
  const job = jobs.get(jobId);
  return job && (!projectId || job.params.projectId === undefined || job.params.projectId === projectId) ? job : undefined;
}

async function reportReceipt(operationId: string, input: ProgressRequest, job?: GenerationJob) {
  let receipt = readReceipt(operationId);
  const projectId = input.projectId;
  if (!receipt || (projectId !== undefined && receipt.projectId !== projectId)) {
    return { jobId: operationId, operationId, status: 'not_found', error: 'generation job not found' };
  }
  if (!job && input.action !== 'params' && receipt.state === 'dispatch_fenced' && receipt.mediaId) {
    try {
      receipt = await recoverGflowReceipt(receipt);
    } catch (error) {
      // A transient inability to check the provider does not invalidate the durable media ID.
      console.warn(`[generate:progress] Gflow recovery check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const base = {
    ...(job ? report(job, input.action) : {}),
    jobId: operationId, operationId, projectId: receipt.projectId, provider: 'gflow',
    toolName: `submit_${receipt.kind}`, providerTaskId: receipt.mediaId, receiptState: receipt.state,
    maxCredits: receipt.maxCredits, progress: 100, result: undefined, results: undefined, resultUrls: undefined,
  };
  if (receipt.state === 'dispatch_fenced' && receipt.mediaId) {
    return { ...base, status: 'running', phase: AWAITING_GFLOW_PROVIDER, progress: Math.min(job?.progress ?? 10, 99),
      retryClass: 'restart-recoverable', retryable: true, code: undefined, error: undefined };
  }
  if (receipt.state === 'completed' && receipt.resultSnapshot) {
    try {
      const result = await gflowReceiptResult(receipt, job?.label);
      return { ...base, status: 'succeeded', phase: 'completed',
        retryClass: 'none', retryable: undefined, code: undefined, error: undefined,
        result: Array.isArray(result) ? result[0] : result, resultUrls: [receipt.resultSnapshot.source] };
    } catch {
      return { ...base, status: 'failed', phase: 'failed', retryClass: 'provider-terminal', ...gflowArtifactUnavailable() };
    }
  }
  return { ...base, status: 'failed', phase: 'failed', ...gflowReceiptFailure(receipt) };
}

async function reportProgress(jobId: string, input: ProgressRequest) {
  const job = visibleJob(jobId, input.projectId);
  if (!job) return reportReceipt(jobId, input);
  if (job.provider !== 'gflow') {
    if (input.action === 'resume') await resumeGenerationJobDownload(jobId);
    return report(job, input.action);
  }
  if (input.action === 'resume' || (input.action !== 'params' && isGflowAwaitingProvider(job))) {
    await resumeGenerationJobDownload(jobId);
  }
  // The cached job result is not proof that the upload is still readable.
  if (job.status === 'succeeded' && job.result?.kind === 'image') return reportReceipt(jobId, input, job);
  return report(job, input.action);
}

const wait = (milliseconds: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

export function generationProgressPlugin(): Plugin {
  return {
    name: 'openchatcut-generation-progress',
    configureServer(server) {
      void initializeGenerationJobs().catch((error) => {
        server.config.logger.error(`[generate:progress] failed to restore operations: ${error instanceof Error ? error.message : String(error)}`);
      });
      server.middlewares.use('/generate/progress', async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed — use POST' }); return; }
        try {
          await initializeGenerationJobs();
          await resumeRestoredJobs();
          const input = await readJson(req);
          if (input.target !== 'generation') throw new Error('target must be generation');
          if (input.projectId !== undefined && (typeof input.projectId !== 'string' || !input.projectId.trim())) {
            throw new Error('invalid projectId');
          }
          if (!input.action || !['params', 'status', 'wait', 'resume'].includes(input.action)) throw new Error('action must be params, status, wait, or resume');
          const jobIds = parseJobIds(input.jobIds);
          if (!jobIds.length) throw new Error('jobIds is required');
          const timeoutSeconds = input.timeoutSeconds ?? 90;
          if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > 3600) throw new Error('timeoutSeconds must be between 0 and 3600');

          if (input.action === 'wait') {
            const deadline = Date.now() + timeoutSeconds * 1000;
            while (Date.now() < deadline) {
              const known = jobIds.map((id) => visibleJob(id, input.projectId));
              if (known.every((job) => !job || TERMINAL.has(job.status) || isGflowAwaitingProvider(job))) break;
              await wait(250);
            }
          }
          const reports = await Promise.all(jobIds.map((id) => reportProgress(id, input)));
          sendJson(res, 200, { target: 'generation', action: input.action, reports });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          server.config.logger.error(`[generate:progress] ${message}`);
          sendJson(res, 400, { error: message });
        }
      });
    },
  };
}
