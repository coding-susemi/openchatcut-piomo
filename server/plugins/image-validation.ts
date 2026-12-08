// Image request validation, split out of image.ts to stay under the 500-line
// source ceiling. Pure functions only: no network, no disk.
import { buildFalCatalogImageRequest, type FalCatalogInput } from './fal-catalog-input.ts';
import { buildGflowImageRequest, type GflowImageRequest } from '../gflow/requests.ts';

const ASPECTS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '4:5', '5:4', '21:9']);
const SIZES = new Set(['512px', '1K', '2K', '4K']);
const QUALITIES = new Set(['low', 'medium', 'high', 'auto']);
const OUTPUT_FORMATS = new Set(['png', 'jpeg', 'webp']);
const BACKGROUNDS = new Set(['transparent', 'opaque', 'auto']);
const MODERATIONS = new Set(['low', 'auto']);
const INPUT_FIDELITIES = new Set(['low', 'high']);

export interface ImageRequest {
  model?: string;
  operationId?: string;
  projectId?: string;
  name?: string;
  gflowModel?: string;
  falModel?: string;
  prompt?: string;
  aspectRatio?: string;
  imageSize?: string;
  width?: number;
  height?: number;
  quality?: string;
  count?: number;
  referencePaths?: string[];
  maskPath?: string;
  background?: string;
  moderation?: string;
  inputFidelity?: string;
  outputFormat?: string;
  outputCompression?: number;
  seed?: number;
  /** MiniMax image-01 only: prompt_optimizer (official default false). */
  promptOptimizer?: boolean;
}

export function validateGflowImage(input: ImageRequest): GflowImageRequest {
  if (input.referencePaths !== undefined && (!Array.isArray(input.referencePaths) || input.referencePaths.length)
    || input.maskPath !== undefined || input.width !== undefined || input.height !== undefined) {
    throw new Error('gflow image is text-to-image only; use aspectRatio for framing');
  }
  const aspect = input.aspectRatio === undefined ? '16:9' : input.aspectRatio;
  const checked = buildGflowImageRequest({
    model: input.gflowModel, aspect, prompt: input.prompt, count: input.count,
  }, { outDir: '' });
  if (!checked.ok) throw new Error(checked.error.messageKey);
  return { model: checked.value.model, aspect: aspect as GflowImageRequest['aspect'], prompt: input.prompt!.trim(), count: 1 };
}

export interface ValidImageRequest {
  model: 'gpt-image-2' | 'nano-banana' | 'image-01' | 'wavespeed' | 'byteplus' | 'grok-imagine' | 'agnes-image' | 'fal';
  falModel?: string;
  falInput?: FalCatalogInput;
  prompt: string;
  aspectRatio?: string;
  imageSize: string;
  width?: number;
  height?: number;
  quality: string;
  count: number;
  referencePaths: string[];
  maskPath?: string;
  background?: 'transparent' | 'opaque' | 'auto';
  moderation?: 'low' | 'auto';
  inputFidelity?: 'low' | 'high';
  outputFormat: 'png' | 'jpeg' | 'webp';
  outputCompression?: number;
  seed?: number;
  promptOptimizer?: boolean;
}

function customDimensions(input: ImageRequest, model: ValidImageRequest['model']) {
  const width = input.width;
  const height = input.height;
  if ((width == null) !== (height == null)) throw new Error('width and height must be provided together');
  if (width == null || height == null) return {};
  if (input.aspectRatio != null) throw new Error('custom width/height cannot be combined with aspectRatio');
  if (model === 'nano-banana') throw new Error('custom width/height are not supported by nano-banana');
  if (model === 'grok-imagine') throw new Error('custom width/height are not supported by grok-imagine');
  if (model === 'agnes-image') throw new Error('custom width/height are not supported by agnes-image; use imageSize and aspectRatio');
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw new Error('width and height must be integers');
  const [minimum, maximum, divisor] = model === 'image-01' ? [512, 2048, 8] : [512, 3840, 16];
  if (width < minimum || width > maximum || height < minimum || height > maximum) {
    throw new Error(`${model} width and height must be between ${minimum} and ${maximum}`);
  }
  if (width % divisor || height % divisor) throw new Error(`${model} width and height must be divisible by ${divisor}`);
  const aspect = width / height;
  if (model === 'gpt-image-2' && (aspect < 1 / 3 || aspect > 3)) throw new Error('gpt-image-2 custom aspect ratio must be between 1:3 and 3:1');
  return { width, height };
}

function validateGptOptions(input: ImageRequest, hasReferences: boolean) {
  if (input.background != null && !BACKGROUNDS.has(input.background)) throw new Error('background must be transparent, opaque, or auto');
  if (input.moderation != null && !MODERATIONS.has(input.moderation)) throw new Error('moderation must be low or auto');
  if (input.inputFidelity != null && !INPUT_FIDELITIES.has(input.inputFidelity)) throw new Error('inputFidelity must be low or high');
  if (input.inputFidelity != null && !hasReferences) throw new Error('inputFidelity requires reference images');
  if (input.maskPath != null && !hasReferences) throw new Error('maskPath requires reference images');
  if (input.outputFormat != null && !OUTPUT_FORMATS.has(input.outputFormat)) throw new Error('outputFormat must be png, jpeg, or webp');
  if (input.outputCompression != null && (!Number.isInteger(input.outputCompression) || input.outputCompression < 0 || input.outputCompression > 100)) {
    throw new Error('outputCompression must be an integer between 0 and 100');
  }
  if (input.outputCompression != null && (input.outputFormat ?? 'png') === 'png') {
    throw new Error('outputCompression requires outputFormat jpeg or webp');
  }
}

function rejectForeignImageOptions(input: ImageRequest, model: ValidImageRequest['model']) {
  if (model !== 'gpt-image-2') {
    const gptOnly = [input.maskPath, input.background, input.moderation, input.inputFidelity, input.outputFormat, input.outputCompression, input.quality];
    if (gptOnly.some((value) => value != null)) throw new Error(`GPT Image options are not supported by ${model}`);
  }
  if (model !== 'image-01' && input.promptOptimizer != null) {
    throw new Error('promptOptimizer is supported by image-01 (MiniMax) only');
  }
  if (model !== 'image-01' && input.seed != null) throw new Error('seed is supported by image-01 (MiniMax) only');
}

/** Pure request validation — exported for unit checks. */
export function validateImageRequest(input: ImageRequest): ValidImageRequest {
  const model = String(input.model ?? 'gpt-image-2');
  if (model === 'fal') {
    if (!input.falModel?.trim()) throw new Error('Choose a Fal image model in Settings or specify falModel');
    for (const key of ['width', 'height', 'quality', 'maskPath', 'background', 'moderation', 'inputFidelity', 'outputFormat', 'outputCompression', 'seed', 'promptOptimizer'] as const) {
      if (input[key] !== undefined) throw new Error(`${key} is not supported by the Fal image integration`);
    }
    const falInput: FalCatalogInput = {
      falModel: input.falModel, prompt: String(input.prompt ?? '').trim(), count: input.count ?? 1,
      aspectRatio: input.aspectRatio, resolution: input.imageSize === '512px' ? '0.5K' : input.imageSize,
      imageUrls: input.referencePaths ?? [],
    };
    buildFalCatalogImageRequest(falInput);
    return { model, falModel: input.falModel, falInput, prompt: falInput.prompt, count: input.count ?? 1,
      referencePaths: input.referencePaths ?? [], aspectRatio: input.aspectRatio ?? '16:9',
      imageSize: input.imageSize ?? '1K', quality: 'high', outputFormat: 'png' };
  }
  if (model !== 'gpt-image-2' && model !== 'nano-banana' && model !== 'image-01' && model !== 'wavespeed' && model !== 'byteplus' && model !== 'grok-imagine' && model !== 'agnes-image') {
    throw new Error(`unsupported model ${model}`);
  }
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) throw new Error('prompt is required');
  const dimensions = customDimensions(input, model);
  const aspectRatio = dimensions.width ? undefined : String(input.aspectRatio ?? '16:9');
  const imageSize = String(input.imageSize ?? '1K');
  const quality = String(input.quality ?? 'high');
  const count = input.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error('count must be an integer between 1 and 10');
  if (aspectRatio && !ASPECTS.has(aspectRatio)) throw new Error(`unsupported aspect ratio ${aspectRatio}`);
  if (model === 'agnes-image') {
    if (!['1K', '2K', '3K', '4K'].includes(imageSize)) throw new Error('agnes-image imageSize must be 1K, 2K, 3K, or 4K');
  } else if (!SIZES.has(imageSize)) throw new Error(`unsupported image size ${imageSize}`);
  if (!QUALITIES.has(quality)) throw new Error(`unsupported quality ${quality}`);
  const referencePaths = input.referencePaths ?? [];
  const referenceLimit = model === 'nano-banana' ? 14 : model === 'gpt-image-2' ? 16 : model === 'image-01' ? 1 : model === 'agnes-image' ? 8 : 0;
  // wavespeed and byteplus (Seedream) are text-to-image only in this integration; no reference-image support yet.
  if (referencePaths.length > referenceLimit) {
    throw new Error(`too many reference images for ${model}`);
  }
  rejectForeignImageOptions(input, model);
  if (model === 'image-01') {
    if (prompt.length > 1500) throw new Error('image-01 prompt must be at most 1500 characters');
    if (count > 9) throw new Error('image-01 supports at most 9 images per call');
    if (aspectRatio === '4:5' || aspectRatio === '5:4') throw new Error(`image-01 does not support aspect ratio ${aspectRatio}`);
    if (input.promptOptimizer !== undefined && typeof input.promptOptimizer !== 'boolean') {
      throw new Error('promptOptimizer must be a boolean');
    }
    if (input.seed != null && !Number.isSafeInteger(input.seed)) throw new Error('seed must be a safe integer');
  } else if (model === 'gpt-image-2') {
    if (prompt.length > 32_000) throw new Error('gpt-image-2 prompt must be at most 32000 characters');
    if (imageSize === '512px') throw new Error('gpt-image-2 imageSize must be 1K, 2K, or 4K');
    validateGptOptions(input, referencePaths.length > 0);
  } else if (model === 'grok-imagine') {
    if (count > 4) throw new Error('grok-imagine supports at most 4 images per call');
    if (imageSize === '512px' || imageSize === '4K') throw new Error('grok-imagine imageSize must be 1K or 2K');
    if (aspectRatio && !['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'].includes(aspectRatio)) {
      throw new Error(`grok-imagine does not support aspect ratio ${aspectRatio}`);
    }
    if (prompt.length > 8000) throw new Error('grok-imagine prompt must be at most 8000 characters');
  } else if (model === 'agnes-image') {
    if (count > 4) throw new Error('agnes-image supports at most 4 images per call');
    if (aspectRatio && !['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'].includes(aspectRatio)) {
      throw new Error(`agnes-image does not support aspect ratio ${aspectRatio}`);
    }
  }
  return {
    model,
    prompt,
    aspectRatio,
    imageSize,
    ...dimensions,
    quality,
    count,
    referencePaths,
    maskPath: input.maskPath,
    background: input.background as ValidImageRequest['background'],
    moderation: input.moderation as ValidImageRequest['moderation'],
    inputFidelity: input.inputFidelity as ValidImageRequest['inputFidelity'],
    outputFormat: (input.outputFormat ?? 'png') as ValidImageRequest['outputFormat'],
    outputCompression: input.outputCompression,
    seed: input.seed,
    promptOptimizer: input.promptOptimizer,
  };
}
