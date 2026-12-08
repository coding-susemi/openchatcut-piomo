import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { GflowArtifacts } from './artifacts.ts';
import { readGflowCredits } from './credits.ts';
import { readGflowResult } from './errors.ts';
import { checkDataDownload, checkDataMedia, checkImageResult, checkVideoResult } from './json.ts';
import { checkModels } from './models.ts';
import {
  acquireRecovery, claimReceipt, fenceReceipt, matchedReceipt, readReceipt, recordOutcome, withReceiptLease,
  type GflowIdentity, type GflowReceipt,
} from './receipt-store.ts';
import { buildGflowImageRequest, buildGflowVideoRequest } from './requests.ts';
import type {
  GflowProcessRunner, GflowReader as Reader, GflowRecovery as Recovery, GflowRunOptions,
  GflowSubmitter as Submitter,
} from './types.ts';

export class GflowReader implements Reader {
  private readonly runner: GflowProcessRunner;
  private readonly profileName?: string;
  constructor(runner: GflowProcessRunner, profileName?: string) {
    this.runner = runner;
    this.profileName = profileName;
  }
  async readCredits() {
    return readGflowCredits(await this.runner.run(['credits', 'user', '--json', ...profileArgs(this.profileName)]));
  }
  async readModels() {
    const parsed = readGflowResult(await this.runner.run(['models', '--json']), checkModels);
    if (!parsed.ok) throw new Error(parsed.error.messageKey);
    return parsed.value;
  }
  async readStatus() {
    const credits = await this.readCredits();
    return { available: credits.available, credits };
  }
}

export interface GflowSubmission extends GflowIdentity {
  readonly input: unknown;
  readonly registerProviderTask: (provider: 'gflow', mediaId: string) => Promise<void>;
}

const profileArgs = (name?: string) => name ? ['--profile', name] : [];

// Serialize balance -> cap -> fence -> dispatch, not just individual child processes.
let submissionLane = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = submissionLane.then(work);
  submissionLane = run.then(() => undefined, () => undefined);
  return run;
}

export class GflowSubmitter implements Submitter<GflowSubmission, GflowReceipt> {
  private readonly runner: GflowProcessRunner;
  private readonly configuredCap: number;
  private readonly artifacts: GflowArtifacts;
  private readonly config: { profileName?: string; strictZeroSpend?: () => boolean; uploadUrlsOnly?: boolean };

  constructor(
    runner: GflowProcessRunner, configuredCap: number, artifacts = new GflowArtifacts(),
    config: GflowSubmitter['config'] = {},
  ) {
    this.runner = runner;
    this.configuredCap = configuredCap;
    this.artifacts = artifacts;
    this.config = config;
  }

  private strictZeroSpend() {
    return process.env.GFLOW_STRICT_ZERO_SPEND === '1' || this.config.strictZeroSpend?.() === true;
  }

  submit(request: GflowSubmission, options?: GflowRunOptions): Promise<GflowReceipt> {
    return serialized(() => this.dispatch(request, options));
  }

  private async dispatch(request: GflowSubmission, options?: GflowRunOptions): Promise<GflowReceipt> {
    const { operationId, projectId, kind, fingerprint } = request;
    const identity = { operationId, projectId, kind, fingerprint };
    const existing = matchedReceipt(identity);
    if (existing && existing.state !== 'prepared') return existing;
    options?.signal?.throwIfAborted();
    if (kind === 'video' && this.strictZeroSpend()) throw new Error('gflow.validation.strictZeroSpend');
    const reader = new GflowReader(this.runner, this.config.profileName);
    const context = { outDir: this.artifacts.stagePath(operationId), profileName: this.config.profileName };
    const built = kind === 'image' ? buildGflowImageRequest(request.input, context)
      : buildGflowVideoRequest(request.input, {
        ...context, models: await reader.readModels(), configuredCap: this.configuredCap,
        balance: (await reader.readCredits()).balance,
        strictZeroSpend: this.strictZeroSpend(), uploadUrlsOnly: this.config.uploadUrlsOnly,
      });
    if (!built.ok) throw new Error(built.error.messageKey);
    const maxCredits = 'maxCredits' in built.value ? Number(built.value.maxCredits) : 0;
    if (existing && existing.maxCredits !== maxCredits) throw new Error('Prepared Gflow cap changed');
    options?.signal?.throwIfAborted();
    if (!existing && !claimReceipt(identity, maxCredits)) return matchedReceipt(identity)!;
    const ownerId = randomUUID();
    fenceReceipt(operationId, ownerId); // Acquire ownership before touching staging.
    return withReceiptLease(operationId, ownerId,
      () => this.runOwned(request, built.value.argv, ownerId, options));
  }

  private async runOwned(request: GflowSubmission, argv: readonly string[], ownerId: string, options?: GflowRunOptions) {
    const { operationId, projectId, kind } = request;
    try {
      await this.artifacts.prepare(operationId);
      if (kind === 'video' && this.strictZeroSpend()) {
        await this.artifacts.cleanup(operationId);
        return recordOutcome(operationId, { state: 'failed', retryable: false }, ownerId);
      }
      const result = await this.runner.run(argv, options);
      const parsed = kind === 'image' ? readGflowResult(result, checkImageResult, { postFence: true })
        : readGflowResult(result, checkVideoResult, { postFence: true });
      if (!parsed.ok) {
        if (parsed.error.mediaId) recordOutcome(operationId, {
          state: 'dispatch_fenced', mediaId: parsed.error.mediaId,
        }, ownerId);
        if (parsed.error.charged === 'no') {
          await this.artifacts.cleanup(operationId);
          return recordOutcome(operationId, { state: 'failed', failure: parsed.error, retryable: false }, ownerId);
        }
        return recoverFenced(this.runner, this.artifacts, { operationId, projectId }, ownerId, options, this.config.profileName);
      }
      const item = 'images' in parsed.value ? parsed.value.images[0] : undefined;
      const mediaId = 'media_id' in parsed.value ? parsed.value.media_id : item?.media_name;
      const path = 'local_path' in parsed.value ? parsed.value.local_path : item?.local_path;
      if (!mediaId || !path) throw new Error('Gflow result missing media identity');
      recordOutcome(operationId, { state: 'dispatch_fenced', mediaId }, ownerId);
      await request.registerProviderTask('gflow', mediaId);
      const resultSnapshot = await this.artifacts.publish(operationId, kind, path);
      if (resultSnapshot) return recordOutcome(operationId, { state: 'completed', resultSnapshot }, ownerId);
    } catch (error) {
      // A spawn, acceptance write or publish failure is never an invitation to submit again.
      if (options?.signal?.aborted) throw error;
    }
    return recoverFenced(this.runner, this.artifacts, { operationId, projectId }, ownerId, options, this.config.profileName);
  }
}

export interface GflowRecoveryRequest { readonly operationId: string; readonly projectId: string }

export class GflowRecovery implements Recovery<GflowRecoveryRequest, GflowReceipt> {
  private readonly runner: GflowProcessRunner;
  private readonly artifacts: GflowArtifacts;
  private readonly profileName?: string;
  constructor(runner: GflowProcessRunner, artifacts = new GflowArtifacts(), profileName?: string) {
    this.runner = runner;
    this.artifacts = artifacts;
    this.profileName = profileName;
  }

  recover(request: GflowRecoveryRequest, options?: GflowRunOptions): Promise<
    GflowReceipt & { recoveryStatus?: 'not_recoverable_yet' }
  > {
    return serialized(async () => {
      const ownerId = randomUUID();
      const { row, acquired } = acquireRecovery(request.operationId, request.projectId, ownerId);
      if (!acquired) return row.state === 'dispatch_fenced'
        ? { ...row, recoveryStatus: 'not_recoverable_yet' as const } : row;
      return withReceiptLease(request.operationId, ownerId,
        () => recoverFenced(this.runner, this.artifacts, request, ownerId, options, this.profileName));
    });
  }
}

async function recoverFenced(
  runner: GflowProcessRunner, artifacts: GflowArtifacts,
  { operationId, projectId }: GflowRecoveryRequest, ownerId: string, options?: GflowRunOptions,
  profileName?: string,
): Promise<GflowReceipt> {
    const row = readReceipt(operationId);
    if (!row || row.projectId !== projectId) throw new Error('Unknown Gflow receipt for project');
    if (row.state !== 'dispatch_fenced') return row;
    options?.signal?.throwIfAborted();
    try {
      // A truncated local file is not proof that the provider copy is missing.
      const landed = await artifacts.publish(operationId, row.kind).catch(() => null);
      if (landed) return recordOutcome(operationId, { state: 'completed', resultSnapshot: landed }, ownerId);
      const id = row.mediaId;
      if (id && !id.startsWith('-') && !id.includes('\0')) {
        const media = readGflowResult(
          await runner.run(['data', 'media', id, '--check', '--json', ...profileArgs(profileName)], options), checkDataMedia,
        );
        if (media.ok && media.value.media_id === id) {
          if (media.value.state === 'still_running') return row;
          if (media.value.state === 'failed') return recordOutcome(operationId, { state: 'failed', retryable: false }, ownerId);
          if (media.value.state === 'generated') {
            const stage = await artifacts.prepare(operationId);
            const destination = join(stage, row.kind === 'image' ? 'output.png' : 'output.mp4');
            const download = readGflowResult(await runner.run([
              'data', 'download', id, '--out', destination, '--json', ...profileArgs(profileName),
            ], options), checkDataDownload);
            if (download.ok && download.value.media_id === id) {
              const snapshot = await artifacts.publish(operationId, row.kind, download.value.path);
              if (snapshot) return recordOutcome(operationId, { state: 'completed', resultSnapshot: snapshot }, ownerId);
            }
          }
        }
      }
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      // No verifiable local or remote evidence. Preserve the spend fence.
    } finally {
      await artifacts.cleanup(operationId);
    }
    return recordOutcome(operationId, { state: 'submission_unknown', retryable: false }, ownerId);
}
