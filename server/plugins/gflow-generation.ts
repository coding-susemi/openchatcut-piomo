import { createHash } from 'node:crypto';
import { GflowArtifacts, verifyPublishedGflowImage } from '../gflow/artifacts.ts';
import { resolveGflowExecutable } from '../gflow/installation.ts';
import type { GflowKind, GflowReceipt } from '../gflow/receipt-store.ts';
import { createGflowProcessRunner } from '../gflow/runner.ts';
import { GflowRecovery, GflowSubmitter } from '../gflow/service.ts';
import type { GflowProcessRunner } from '../gflow/types.ts';
import { getKey } from '../keystore.ts';
import { uploadDir } from '../media-dir.ts';
import { createGenerationJob } from './generation-job-lifecycle.ts';
import { registerGenerationJobResumer } from './generation-job-store.ts';
import { GflowJobPendingRecovery, type GenerationResult } from './generation-job-types.ts';
import { saveVideoResults } from './video-result-save.ts';

export function gflowStrictZeroSpend(): boolean {
  return process.env.GFLOW_STRICT_ZERO_SPEND === '1' || getKey('GFLOW_STRICT_ZERO_SPEND') === '1';
}

const localRunner: GflowProcessRunner = {
  async run(argv, options) {
    const home = getKey('GFLOW_HOME_DIR').trim() || process.env.GFLOW_HOME_DIR;
    const env = { ...process.env, GFLOW_HOME_DIR: home };
    const executable = await resolveGflowExecutable(getKey('GFLOW_BIN_PATH').trim() || undefined, env);
    if (!executable) throw new Error('gflow is not installed');
    return createGflowProcessRunner(executable, { env }).run(argv, options);
  },
};

export function gflowReceiptFailure(receipt: GflowReceipt) {
  return receipt.state === 'failed'
    ? { code: 'gflow_failed', error: receipt.failure?.messageKey ?? 'Gflow generation failed', retryable: false as const }
    : { code: 'submission_unknown', error: 'Gflow submission outcome is unknown; do not resubmit this operation.', retryable: false as const };
}

export function gflowArtifactUnavailable() {
  return {
    code: 'gflow_artifact_unavailable', retryable: false as const,
    error: 'The completed Gflow artifact is missing or unreadable. Restore the local upload or download the existing provider media; do not resubmit.',
  };
}

export async function gflowReceiptResult(receipt: GflowReceipt, label?: string): Promise<GenerationResult | GenerationResult[]> {
  if (receipt.state === 'dispatch_fenced' && receipt.mediaId) throw new GflowJobPendingRecovery(receipt.mediaId);
  const snapshot = receipt.resultSnapshot;
  if (receipt.state !== 'completed' || !snapshot) {
    const { error, ...details } = gflowReceiptFailure(receipt);
    throw Object.assign(new Error(error), details);
  }
  const name = label || (snapshot.kind === 'image' ? 'Gflow image' : 'Gflow video');
  try {
    if (snapshot.kind === 'video') return await saveVideoResults(receipt.operationId, name, snapshot.source);
    await verifyPublishedGflowImage(snapshot);
    return {
      assetId: receipt.operationId, kind: 'image', name, path: snapshot.source,
      durationSeconds: 3, sizeBytes: snapshot.bytes,
    };
  } catch (cause) {
    const { error, ...details } = gflowArtifactUnavailable();
    throw Object.assign(new Error(error, { cause }), details);
  }
}

const recoveryRunners = new Map<GflowKind, GflowProcessRunner>();
const recoveryAttempts = new Map<string, Promise<GflowReceipt>>();

export function recoverGflowReceipt(receipt: Pick<GflowReceipt, 'kind' | 'operationId' | 'projectId'>): Promise<GflowReceipt> {
  const { kind, operationId, projectId } = receipt;
  const existing = recoveryAttempts.get(operationId);
  if (existing) return existing;
  const recovery = new GflowRecovery(
    recoveryRunners.get(kind) ?? localRunner, new GflowArtifacts(uploadDir()), getKey('GFLOW_PROFILE').trim(),
  );
  const attempt = recovery.recover({ operationId, projectId }).finally(() => recoveryAttempts.delete(operationId));
  recoveryAttempts.set(operationId, attempt);
  return attempt;
}

export function registerGflowJobResumer(kind: GflowKind, runner: GflowProcessRunner = localRunner) {
  recoveryRunners.set(kind, runner);
  registerGenerationJobResumer(`submit_${kind}`, 'gflow', async (job) => {
    const projectId = job.params.projectId;
    if (typeof projectId !== 'string') throw new Error('Missing Gflow project ID');
    try {
      const receipt = await recoverGflowReceipt({ kind, operationId: job.operationId, projectId });
      return await gflowReceiptResult(receipt, job.label);
    } catch (error) {
      if (error instanceof GflowJobPendingRecovery || (error && typeof error === 'object' && 'retryable' in error)) throw error;
      throw Object.assign(new Error('Gflow recovery could not verify the submission outcome.', { cause: error }), {
        code: 'submission_unknown', retryable: false,
      });
    }
  });
}

function checkedId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[\w.:-]{1,180}$/.test(value)) throw new Error(`invalid ${field}`);
  return value;
}

export function queueGflowGeneration(
  kind: GflowKind,
  raw: { projectId?: string; operationId?: string; name?: string },
  input: object & { prompt: string },
  runner: GflowProcessRunner = localRunner,
) {
  const projectId = checkedId(raw.projectId, 'projectId');
  const operationId = raw.operationId === undefined ? undefined : checkedId(raw.operationId, 'operationId');
  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length > 300)) throw new Error('invalid name');
  const name = raw.name?.trim() || `${kind === 'image' ? 'Image' : 'Video'} · ${input.prompt.slice(0, 36)}`;
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const params = { kind, model: 'gflow', projectId, input, fingerprint };
  return createGenerationJob(params, async (id, _update, _registerDownload, registerProviderTask) => {
    const cap = Number(getKey('GFLOW_MAX_CREDITS').trim() || process.env.GFLOW_MAX_CREDITS || '30');
    const submitter = new GflowSubmitter(runner, cap, new GflowArtifacts(uploadDir()), {
      profileName: getKey('GFLOW_PROFILE').trim(), strictZeroSpend: gflowStrictZeroSpend, uploadUrlsOnly: true,
    });
    const receipt = await submitter.submit({ operationId: id, projectId, fingerprint, kind, input, registerProviderTask });
    return gflowReceiptResult(receipt, name);
  }, { operationId, provider: 'gflow', toolName: `submit_${kind}`, label: name });
}
