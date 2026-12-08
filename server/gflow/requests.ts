// Server-only: upload resolution and credit authorization are not renderer responsibilities.
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isSafeUploadName, resolveUploadFile, uploadNameOfSource, uploadReadDirs } from '../media-dir.ts';
import type { RuntimeProfile } from '../runtime-profile.ts';
import { isPositiveInteger, isRecord, isText } from './json.ts';
import {
  IMAGE_ASPECTS, VIDEO_ASPECTS, resolveModelAlias, type GflowModels,
} from './models.ts';

export const IMAGE_MODELS = ['nano2', 'nano-pro', 'nano2-lite', 'image4'] as const;
export type GflowVideoMode = 't2v' | 'i2v' | 'r2v';
type ImageModel = typeof IMAGE_MODELS[number];
type ImageAspect = typeof IMAGE_ASPECTS[number];
type VideoAspect = typeof VIDEO_ASPECTS[number];

export interface GflowImageRequest {
  readonly model?: ImageModel;
  readonly aspect: ImageAspect;
  readonly prompt: string;
  readonly count?: 1;
}

export interface GflowVideoRequest {
  readonly mode: GflowVideoMode;
  readonly model?: string;
  readonly aspect: VideoAspect;
  readonly durationSeconds: number;
  readonly prompt: string;
  readonly count?: 1;
  readonly initialFrame?: string;
  readonly endFrame?: string;
  readonly refImages?: readonly string[];
  readonly refVideos?: readonly string[];
  readonly refAudios?: readonly string[];
  readonly maxCredits: number;
}

type ValidationCode =
  | 'invalidRequest' | 'invalidPrompt' | 'invalidCount' | 'invalidMode' | 'invalidModel' | 'invalidAspect'
  | 'invalidDuration' | 'initialFrameRequired' | 'endFrameNotAllowed' | 'endFrameDuration'
  | 'framesNotAllowed' | 'framesAndRefs' | 'invalidReferences' | 'unsupportedReferenceType'
  | 'referencesRequired' | 'referencesNotAllowed' | 'invalidUpload' | 'invalidMaxCredits'
  | 'creditsUnavailable' | 'strictZeroSpend';

export interface GflowValidationError {
  readonly status: 400;
  readonly code: ValidationCode;
  readonly messageKey: `gflow.validation.${ValidationCode}`;
}

type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: GflowValidationError };

interface BuildContext {
  /** Output staging directory and optional profile come from server configuration, never request JSON. */
  readonly outDir: string;
  readonly profileName?: string;
}

interface UploadContext {
  readonly runtimeProfile?: RuntimeProfile;
  readonly configuredMediaDir?: string;
  readonly uploadUrlsOnly?: boolean;
}

export interface GflowVideoBuildContext extends BuildContext, UploadContext {
  readonly models: GflowModels;
  readonly configuredCap: number;
  /** Current balance, refreshed by the service before the paid dispatch fence. */
  readonly balance: number | null;
  readonly strictZeroSpend?: boolean;
}

function invalid(code: ValidationCode): { ok: false; error: GflowValidationError } {
  return { ok: false, error: { status: 400, code, messageKey: `gflow.validation.${code}` } };
}

function isChoice<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some((choice) => choice === value);
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveInputUpload(source: unknown, context: UploadContext): string | null {
  if (!isText(source)) return null;
  const byUrl = source.startsWith('/media/uploads/');
  if (context.uploadUrlsOnly && !byUrl) return null;
  const name = byUrl ? uploadNameOfSource(source) : isAbsolute(source) ? basename(source) : null;
  if (!name || !isSafeUploadName(name) || name.includes(':') || /[. ]$/.test(name)) return null;
  try {
    const roots = uploadReadDirs(context.runtimeProfile, context.configuredMediaDir);
    const file = resolveUploadFile(name, context.runtimeProfile, context.configuredMediaDir);
    if (!file || !isAbsolute(file) || (!byUrl && !samePath(source, file))) return null;
    // resolveUploadFile also supports catalog references; gflow only accepts files in active upload roots.
    const root = roots.find((directory) => samePath(file, join(directory, name)));
    if (!root) return null;
    const realFile = realpathSync(file);
    return samePath(dirname(realFile), realpathSync(root)) && statSync(realFile).isFile() ? realFile : null;
  } catch {
    return null;
  }
}

function profileArgs(context: BuildContext): string[] {
  return context.profileName ? ['--profile', context.profileName] : [];
}

/** K-2: never omit the cap and never interpret zero as a dry-run. */
export function capVideoCredits(
  requested: unknown, configuredCap: number, balance: number | null,
): ValidationResult<number> {
  if (!isPositiveInteger(requested) || !isPositiveInteger(configuredCap)) return invalid('invalidMaxCredits');
  if (!isPositiveInteger(balance)) return invalid('creditsUnavailable');
  return { ok: true, value: Math.min(requested, configuredCap, balance) };
}

export function buildGflowImageRequest(input: unknown, context: BuildContext): ValidationResult<{
  readonly argv: readonly string[]; readonly model: ImageModel;
}> {
  if (!isRecord(input)) return invalid('invalidRequest');
  const model = input.model === undefined ? 'nano2' : input.model;
  if (!isChoice(IMAGE_MODELS, model)) return invalid('invalidModel');
  if (!isChoice(IMAGE_ASPECTS, input.aspect)) return invalid('invalidAspect');
  if (input.count !== undefined && input.count !== 1) return invalid('invalidCount');
  if (!isText(input.prompt) || input.prompt.includes('\0')) return invalid('invalidPrompt');
  return { ok: true, value: { model, argv: [
    'image', 't2i', '--model', model, '--aspect', input.aspect, '--count', '1',
    '--out', context.outDir, '--json', ...profileArgs(context), '--', input.prompt.trim(),
  ] } };
}

function readRefs(value: unknown): readonly string[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every(isText) ? value : null;
}

function validateVideo(
  input: unknown,
  context: UploadContext & { strictZeroSpend?: boolean; models?: GflowModels },
) {
  if (context.strictZeroSpend || process.env.GFLOW_STRICT_ZERO_SPEND === '1') return invalid('strictZeroSpend');
  if (!isRecord(input)) return invalid('invalidRequest');
  const mode = input.mode;
  if (mode !== 't2v' && mode !== 'i2v' && mode !== 'r2v') return invalid('invalidMode');
  if (input.model !== undefined && (!isText(input.model) || !/^[a-z0-9][a-z0-9.-]*$/.test(input.model))) {
    return invalid('invalidModel');
  }
  const model = !context.models ? undefined : input.model === undefined ? context.models.video.defaultModel
    : resolveModelAlias(context.models.video, input.model);
  if (context.models && !model) return invalid('invalidModel');
  if (!isChoice(VIDEO_ASPECTS, input.aspect) || (context.models && !context.models.video.aspects.includes(input.aspect))) {
    return invalid('invalidAspect');
  }
  if (input.count !== undefined && input.count !== 1) return invalid('invalidCount');
  if (!isText(input.prompt) || input.prompt.includes('\0')) return invalid('invalidPrompt');
  const duration = input.durationSeconds;
  if (!isPositiveInteger(duration) || (model && !model.durations.includes(duration))) return invalid('invalidDuration');

  const refs = readRefs(input.refImages);
  const videoRefs = readRefs(input.refVideos);
  const audioRefs = readRefs(input.refAudios);
  if (!refs || !videoRefs || !audioRefs) return invalid('invalidReferences');
  if (videoRefs.length || audioRefs.length) return invalid('unsupportedReferenceType');
  const initial = input.initialFrame !== undefined;
  const end = input.endFrame !== undefined;
  if ((initial || end) && refs.length) return invalid('framesAndRefs');
  if (end && mode !== 'i2v') return invalid('endFrameNotAllowed');
  if (end && duration > 10) return invalid('endFrameDuration');
  if (initial && mode !== 'i2v') return invalid('framesNotAllowed');
  if (mode === 'i2v' && !initial) return invalid('initialFrameRequired');
  if (mode === 'r2v' && !refs.length) return invalid('referencesRequired');
  if (mode !== 'r2v' && refs.length) return invalid('referencesNotAllowed');
  if (model?.refCap !== undefined && refs.length > model.refCap) return invalid('invalidReferences');

  if (!isPositiveInteger(input.maxCredits)) return invalid('invalidMaxCredits');
  const attachments: string[] = [];
  for (const [flag, source] of [
    ...(initial ? [['--initial-frame', input.initialFrame] as const] : []),
    ...(end ? [['--end-frame', input.endFrame] as const] : []),
    ...refs.map((ref) => ['--ref', ref] as const),
  ]) {
    const file = resolveInputUpload(source, context);
    if (!file) return invalid('invalidUpload');
    attachments.push(flag, file);
  }
  return { ok: true as const, value: {
    mode, model, duration, prompt: input.prompt.trim(), aspect: input.aspect, requested: input.maxCredits, attachments,
  } };
}

/** Validate renderer inputs before queuing; the submitter rechecks against the live catalog. */
export function validateGflowVideoRequest(input: unknown, strictZeroSpend: boolean) {
  return validateVideo(input, { strictZeroSpend, uploadUrlsOnly: true });
}

export function buildGflowVideoRequest(input: unknown, context: GflowVideoBuildContext): ValidationResult<{
  readonly argv: readonly string[]; readonly maxCredits: number; readonly model: string;
}> {
  const checked = validateVideo(input, context);
  if (!checked.ok) return checked;
  const { mode, model, duration, prompt, aspect, requested, attachments } = checked.value;
  if (!model) return invalid('invalidModel');
  const cap = capVideoCredits(requested, context.configuredCap, context.balance);
  if (!cap.ok) return cap;
  return { ok: true, value: { model: model.alias, maxCredits: cap.value, argv: [
    'video', mode, '--model', model.alias, '--aspect', aspect, '--duration', String(duration),
    '--count', '1', '--max-credits', String(cap.value), '--out-dir', context.outDir,
    '--json', ...profileArgs(context), ...attachments, '--', prompt,
  ] } };
}
