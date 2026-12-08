// Video route registration, split out of video.ts to stay under the 500-line
// source ceiling. The provider runners are passed in, so the dependency stays
// one-way: video.ts imports this module and this module never imports video.ts.
import { getKey } from '../keystore.ts';
import { gflowStrictZeroSpend } from './gflow-generation.ts';
import type { GflowProcessRunner } from '../gflow/types.ts';
import type { GflowVideoRequest } from '../gflow/requests.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import {
  createGenerationJob,
  registerGenerationJobResumer,
  type GenerationJobSnapshot,
  type GenerationResult,
  type RegisterGenerationDownload,
  type RegisterGenerationProviderTask,
} from './generation-jobs.ts';
import { materializeVideoReferences, ServerReferencePreflightError } from './video-media.ts';
import {
  validateGflowVideo, validateVideoRequest, validateSavedVideoRequest,
  type ValidVideoRequest, type VideoRequest,
} from './video-validation.ts';

export interface VideoOptions {
  gflowRunner?: GflowProcessRunner;
  seedanceBaseUrl: string;
  seedanceApiKey: string;
  seedanceModel: string;
  klingBaseUrl: string;
  klingApiKey: string;
  klingModel: string;
  minimaxBaseUrl: string;
  minimaxApiKey: string;
  minimaxModel: string;
  byteplusBaseUrl: string;
  byteplusApiKey: string;
  byteplusModel: string;
  xaiBaseUrl: string;
  xaiApiKey: string;
  xaiVideoModel: string;
  ofoxBaseUrl: string;
  ofoxApiKey: string;
  ofoxVideoModel: string;
  agnesBaseUrl: string;
  agnesApiKey: string;
  agnesVideoModel: string;
  geminiBaseUrl: string;
  geminiApiKey: string;
  geminiOmniVideoModel: string;
}

/** The provider-side operation runner the route layer delegates to. */
export interface VideoJobRunner {
  queueGflow?: (raw: VideoRequest, input: GflowVideoRequest) => ReturnType<typeof createGenerationJob>;
  expectedResultCount: (input: Pick<ValidVideoRequest, 'model' | 'returnLastFrame'>) => number;
  run: (
    operationId: string,
    name: string,
    input: ValidVideoRequest,
    options: VideoOptions,
    registerDownload: RegisterGenerationDownload,
    registerProviderTask: RegisterGenerationProviderTask,
    providerTaskId?: string,
    storedResultUrls?: readonly string[],
  ) => Promise<GenerationResult | GenerationResult[]>;
}

async function readJson(req: IncomingMessage): Promise<VideoRequest> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > 1_000_000) throw new Error('request body too large');
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as VideoRequest;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

/** Resume support for queued video jobs, one resumer per provider. */
export function registerVideoJobResumers(options: VideoOptions, runner: VideoJobRunner): void {
  for (const provider of ['seedance2', 'kling', 'hailuo', 'byteplus', 'grok-imagine-video', 'ofox', 'agnes-video', 'fal', 'gemini-omni'] as const) {
    registerGenerationJobResumer('submit_video', provider, async (
      snapshot: GenerationJobSnapshot,
      _update,
      registerDownload,
      registerProviderTask,
    ) => {
      const input = validateSavedVideoRequest(snapshot.params as VideoRequest);
      const name = snapshot.label
        || String(input.name ?? '').trim()
        || `Video · ${(input.prompt || input.multiPrompts?.[0]?.prompt || input.model).slice(0, 36)}`;
      return runner.run(
        snapshot.operationId,
        name,
        input,
        options,
        registerDownload,
        registerProviderTask,
        snapshot.providerTaskId,
        snapshot.resultUrls,
      );
    });
  }
}

/** `POST /generate/video` — validate, queue, and return the 202 snapshot. */
export function registerVideoRoute(server: ViteDevServer, options: VideoOptions, runner: VideoJobRunner): void {
  server.middlewares.use('/generate/video', async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed — use POST' }); return; }
    try {
      const raw = await readJson(req);
      if (raw.model === 'gflow') {
        if (!runner.queueGflow) throw new Error('gflow video is not configured');
        // The browser already maps asset references to upload URLs. Do not invoke
        // generic materialization (which accepts timeline slices) on this path.
        sendJson(res, 202, await runner.queueGflow(raw, validateGflowVideo(raw, gflowStrictZeroSpend())));
        return;
      }
      if (raw.model === 'fal' && !raw.falModel) raw.falModel = getKey('FAL_VIDEO_MODEL').trim() || undefined;
      const input = validateVideoRequest(await materializeVideoReferences(raw));
      // Persist the resolved choice so settings changes cannot redirect a retry.
      if (input.model === 'fal') raw.falModel = input.falModel;
      const name = String(input.name ?? '').trim() || `Video · ${(input.prompt || input.multiPrompts?.[0]?.prompt || input.model).slice(0, 36)}`;
      const submitArgs = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'operationId'));
      const submission = await createGenerationJob(
        { kind: 'video', ...input },
        (operationId, _update, registerDownload, registerProviderTask) => runner.run(
          operationId,
          name,
          input,
          options,
          registerDownload,
          registerProviderTask,
        ),
        {
          operationId: raw.operationId,
          provider: input.model,
          toolName: 'submit_video',
          label: name,
          submitArgs,
          sourceRevisions: input.sourceRevisions,
          expectedResultCount: runner.expectedResultCount(input),
        },
      );
      sendJson(res, 202, submission);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      server.config.logger.error(`[generate:video] ${message}`);
      if (error instanceof ServerReferencePreflightError) {
        sendJson(res, 400, { error: message, code: error.code, issues: error.issues });
      } else {
        sendJson(res, 400, { error: message });
      }
    }
  });
}
