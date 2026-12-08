import type { MediaAsset, TimelineState } from '../editor/types';
import { isComplete, type JobReportBase } from '../agent/progress/job-model';

export interface TrackGenerationProgressArgs {
  action: 'params' | 'status' | 'wait' | 'resume';
  jobIds: string[];
  projectId?: string;
  timeoutSeconds?: number;
}

export interface GenerationJobResult {
  assetId?: string;
  kind?: 'audio' | 'video' | 'image';
  name?: string;
  path?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
}

export interface GenerationJobReport extends JobReportBase<'queued' | 'running' | 'succeeded' | 'failed' | 'not_found'> {
  jobId: string;
  operationId?: string;
  projectId?: string;
  receiptState?: 'prepared' | 'dispatch_fenced' | 'completed' | 'failed' | 'submission_unknown';
  maxCredits?: number;
  params?: Record<string, unknown>;
  label?: string;
  toolName?: string;
  submitArgsVersion?: 1;
  submitArgs?: Record<string, unknown>;
  provider?: string;
  model?: string;
  sourceRevisions?: string[];
  providerTaskId?: string;
  resultUrls?: string[];
  retryClass?: 'none' | 'provider-retryable' | 'provider-terminal' | 'download-retryable' | 'restart-recoverable' | 'legacy-unknown';
  timestamps?: {
    createdAt?: number;
    submittedAt?: number;
    acceptedAt?: number;
    startedAt?: number;
    succeededAt?: number;
    failedAt?: number;
    updatedAt?: number;
  };
  result?: GenerationJobResult;
  results?: GenerationJobResult[];
  pendingDownloadUrl?: string;
}

interface ProgressResponse {
  reports?: GenerationJobReport[];
  error?: string;
}

export function mediaAssetFromGenerationResult(result: GenerationJobResult, fps: number): MediaAsset | null {
  if (!result.assetId || !result.name || !result.path || !result.kind
    || typeof result.durationSeconds !== 'number' || !Number.isFinite(result.durationSeconds)
    || result.durationSeconds <= 0) return null;
  return {
    id: result.assetId, name: result.name, kind: result.kind, src: result.path,
    durationInFrames: Math.max(1, Math.round(result.durationSeconds * fps)),
    width: result.width, height: result.height,
  };
}

export async function trackGenerationProgress(
  args: TrackGenerationProgressArgs,
  state: TimelineState,
): Promise<{ reports: GenerationJobReport[]; completedAssets: MediaAsset[] }> {
  const response = await fetch('/generate/progress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...args, target: 'generation' }),
  });
  const data = await response.json().catch(() => ({})) as ProgressResponse;
  if (!response.ok) throw new Error(data.error ?? `generation progress failed (${response.status})`);
  const requested = new Set(args.jobIds);
  const reports = (data.reports ?? []).filter(report => requested.has(report.jobId)
    && (report.projectId === undefined || report.projectId === args.projectId));
  const existing = new Set((state.assets ?? []).map((asset) => asset.id));
  const completedAssets: MediaAsset[] = [];

  for (const report of reports) {
    const results = report.results?.length ? report.results : report.result ? [report.result] : [];
    if (args.action === 'params' || !args.projectId || report.projectId !== args.projectId || !isComplete(report.status)) continue;
    for (const result of results) {
      const asset = mediaAssetFromGenerationResult(result, state.fps);
      if (!asset || existing.has(asset.id)) continue;
      completedAssets.push(asset);
      existing.add(asset.id);
    }
  }

  return { reports, completedAssets };
}
