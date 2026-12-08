import {
  isNonnegativeInteger, isPositiveInteger, isRecord, isText, parseGflowJson,
  type GflowJsonResult,
} from './json.ts';

export const IMAGE_ASPECTS = ['9:16', '16:9', '1:1', '4:3', '3:4'] as const;
export const VIDEO_ASPECTS = ['9:16', '16:9'] as const;

export interface GflowImageModel {
  readonly name: string;
  /** Primary CLI alias; use this rather than the catalog's wire name in argv. */
  readonly alias: string;
  readonly aliases: readonly string[];
  readonly label?: string;
  readonly isDefault: boolean;
}

export interface GflowVideoModel extends GflowImageModel {
  readonly durations: readonly number[];
  readonly maxDuration: number;
  readonly retiresOn: string | null;
  readonly refCap?: number;
}

interface ModelFamily<Model> {
  readonly models: readonly Model[];
  readonly aspects: readonly string[];
  readonly defaultModel: Model | null;
}

export interface GflowModels {
  readonly image: ModelFamily<GflowImageModel>;
  readonly video: ModelFamily<GflowVideoModel> & {
    readonly tiers: readonly string[];
    readonly retiredModels: readonly GflowVideoModel[];
  };
}

const isAlias = (value: unknown): value is string => isText(value) && /^[a-z0-9][a-z0-9.-]*$/.test(value);

function checkModel(value: unknown): GflowImageModel | null {
  if (!isRecord(value) || !isText(value.name) || !Array.isArray(value.aliases)
    || !value.aliases.every(isAlias) || !value.aliases.length
    || (value.label !== undefined && !isText(value.label))
    || (value.default !== undefined && typeof value.default !== 'boolean')) return null;
  const aliases: string[] = [...value.aliases];
  return {
    name: value.name, alias: aliases[0]!, aliases, isDefault: value.default === true,
    ...(value.label !== undefined ? { label: value.label } : {}),
  };
}

function isUtcDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

function checkVideoModel(value: unknown): GflowVideoModel | null {
  const model = checkModel(value);
  if (!model || !isRecord(value) || !isPositiveInteger(value.max_duration)
    || !Array.isArray(value.durations) || !value.durations.length || !value.durations.every(isPositiveInteger)
    || (value.retires_on != null && !isUtcDate(value.retires_on))
    || (value.ref_cap !== undefined && !isNonnegativeInteger(value.ref_cap))) return null;
  const durations: number[] = [...value.durations];
  if (!durations.includes(value.max_duration) || durations.some((n) => n > (value.max_duration as number))) return null;
  return {
    ...model, durations, maxDuration: value.max_duration, retiresOn: value.retires_on ?? null,
    ...(value.ref_cap !== undefined ? { refCap: value.ref_cap } : {}),
  };
}

function readModels<Model extends GflowImageModel>(
  values: unknown, check: (value: unknown) => Model | null,
): Model[] | null {
  if (!Array.isArray(values)) return null;
  const models: Model[] = [];
  const aliases = new Set<string>();
  for (const value of values as unknown[]) {
    const model = check(value);
    if (!model || model.aliases.some((alias) => aliases.has(alias))) return null;
    model.aliases.forEach((alias) => aliases.add(alias));
    models.push(model);
  }
  return models;
}

function readAspects(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const aspects: string[] = [];
  for (const item of value as unknown[]) {
    if (!isRecord(item) || !isText(item.ratio) || !/^\d+:\d+$/.test(item.ratio)) return null;
    aspects.push(item.ratio);
  }
  return aspects;
}

/** Resolve only active aliases from a parsed family; a removed alias cannot be used for a submit. */
export function resolveModelAlias<Model extends GflowImageModel>(
  family: ModelFamily<Model>, alias: string,
): Model | undefined {
  return family.models.find((model) => model.aliases.includes(alias));
}

function defaultModel<Model extends GflowImageModel>(models: readonly Model[], preferred: string): Model | null {
  return models.find((model) => model.isDefault)
    ?? models.find((model) => model.aliases.includes(preferred))
    ?? models[0] ?? null;
}

export function checkModels(value: unknown, at: Date = new Date()): GflowModels | null {
  if (!Number.isFinite(at.getTime()) || !isRecord(value) || ('status' in value && value.status !== 'ok')
    || !isRecord(value.image) || !isRecord(value.video)) return null;
  const image = readModels(value.image.models, checkModel);
  const video = readModels(value.video.models, checkVideoModel);
  const imageAspects = readAspects(value.image.aspects);
  const videoAspects = readAspects(value.video.aspects);
  const tiers = value.video.tiers;
  if (!image || !video || !imageAspects || !videoAspects || !Array.isArray(tiers) || !tiers.every(isText)) return null;

  const utcToday = at.toISOString().slice(0, 10);
  const active: GflowVideoModel[] = [];
  const retiredModels: GflowVideoModel[] = [];
  for (const model of video) {
    if (model.retiresOn && model.retiresOn <= utcToday) retiredModels.push(model);
    else active.push(model);
  }
  return {
    image: { models: image, aspects: imageAspects, defaultModel: defaultModel(image, 'nano2') },
    video: {
      models: active, aspects: videoAspects, tiers: [...tiers], retiredModels,
      defaultModel: defaultModel(active, 'omni-1.2-flash'),
    },
  };
}

export function parseGflowModels(stdout: string, at: Date = new Date()): GflowJsonResult<GflowModels> {
  return parseGflowJson(stdout, (value) => checkModels(value, at));
}
