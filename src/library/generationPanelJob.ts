export type PanelJobState = 'idle' | 'submitting' | 'queued' | 'running' | 'completed'
  | 'failedBeforeSubmit' | 'downloadRecoverable' | 'outcomeUnknown';
export type PanelJob = {
  state: PanelJobState; operationId?: string; progress?: number; detail?: string;
};
type Json = Record<string, unknown>;
// Only the server's known validation failures and uncharged provider refusals
// allow a fresh submission. An unfamiliar 400 does not prove the dispatch failed.
const validationKeys = new Set([
  'invalidRequest', 'invalidPrompt', 'invalidCount', 'invalidMode', 'invalidModel', 'invalidAspect',
  'invalidDuration', 'initialFrameRequired', 'endFrameNotAllowed', 'endFrameDuration', 'framesNotAllowed',
  'framesAndRefs', 'invalidReferences', 'unsupportedReferenceType', 'referencesRequired', 'referencesNotAllowed',
  'invalidUpload', 'invalidMaxCredits', 'creditsUnavailable', 'strictZeroSpend',
].map(code => `gflow.validation.${code}`));
const unchargedKeys = new Set([
  'gflow.error.uiModeUnavailable', 'gflow.error.flowHostMigrated', 'gflow.error.insufficientCredits',
  'gflow.error.creditCapExceeded', 'gflow.error.reauth',
]);

function isPublishedUpload(path: unknown): boolean {
  if (typeof path !== 'string' || !path.startsWith('/media/uploads/')) return false;
  try {
    const name = decodeURIComponent(path.slice('/media/uploads/'.length));
    return !!name && name.trim() === name && !name.startsWith('.') && !name.endsWith('.')
      && !/[\\/:?#%]/.test(name)
      && !Array.from(name).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
  } catch { return false; }
}
function record(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}
export function jobFromResponse(status: number, raw: unknown, operationId: string): PanelJob {
  const body = record(raw);
  if (status === 202 && body.status === 'queued' && body.operationId === operationId && body.jobId === operationId) {
    return { state: 'queued', operationId };
  }
  return status === 400 ? failure(body, operationId) : { state: 'outcomeUnknown', operationId };
}
function failure(body: Json, operationId: string): PanelJob {
  const detail = typeof body.error === 'string' ? body.error : undefined;
  if (body.code === 'gflow_artifact_unavailable' || body.retryClass === 'download-retryable') {
    return { state: 'downloadRecoverable', operationId };
  }
  if (body.code === 'submission_unknown' || body.exitCode === 23 || detail?.includes('uiSelectorDrift')
    || detail?.includes('identity conflict') || body.charged === 'maybe' || body.charged === 'yes') {
    return { state: 'outcomeUnknown', operationId };
  }
  const refusal = [detail, body.code].find((key): key is string => typeof key === 'string'
    && (validationKeys.has(key) || unchargedKeys.has(key)));
  if (refusal) {
    return { state: 'failedBeforeSubmit', operationId, detail: refusal };
  }
  return { state: 'outcomeUnknown', operationId };
}
export function jobFromProgress(raw: unknown, operationId: string, projectId: string): PanelJob {
  const reports = record(raw).reports;
  const job = Array.isArray(reports) && reports.map(record)
    .find(r => r.operationId === operationId && r.projectId === projectId);
  if (!job) return { state: 'outcomeUnknown', operationId };
  if (job.status === 'succeeded' && job.result != null) {
    return { state: isPublishedUpload(record(job.result).path) ? 'completed' : 'downloadRecoverable', operationId };
  }
  if (job.status === 'running' && job.phase === 'awaiting_provider' && job.providerTaskId) {
    return { state: 'downloadRecoverable', operationId };
  }
  if (job.status === 'queued' || job.status === 'running') return {
    state: job.status, operationId,
    progress: typeof job.progress === 'number' && Number.isFinite(job.progress)
      ? Math.round(Math.max(0, Math.min(99, job.progress))) : undefined,
  };
  return failure(job, operationId);
}

export async function panelPost(route: string, body: object, signal?: AbortSignal) {
  const response = await fetch(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  return { status: response.status, data: await response.json().catch(() => null) as unknown };
}
