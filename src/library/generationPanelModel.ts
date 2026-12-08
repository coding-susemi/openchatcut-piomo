import type { MediaAsset } from '../editor/types';
import { isGflowReady, parseGflowStatus } from '../components/settings/settingsGflowVendor';

export const modes = ['text', 'imageVideo', 'frames', 'broll'] as const;
export type GenerationMode = typeof modes[number];
const imageModels = ['nano2', 'nano-pro', 'nano2-lite', 'image4'];
const videoModels = ['omni-1.2-flash', 'veo-lite', 'veo-lite-lp'];
const videoRatios = ['9:16', '16:9'];
const imageRatios = [...videoRatios, '1:1', '4:3', '3:4'];
const omniDurations = Array.from({ length: 13 }, (_, i) => i + 3);

type Entry = { aliases: string[]; durations?: number[]; maxDuration?: number; retiresOn?: string | null; refCap?: number };
type Family = { models: Entry[]; aspects: string[]; defaultModel: Entry | string | null };
type Catalog = { image: Family; video: Family };

function validVideoLimits({ durations, maxDuration, retiresOn }: Entry) {
  if (!maxDuration || !Number.isSafeInteger(maxDuration) || !durations?.includes(maxDuration)
    || !durations.every(n => Number.isSafeInteger(n) && n > 0 && n <= maxDuration)
    || new Set(durations).size !== durations.length) return false;
  if (retiresOn == null) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(retiresOn)) return false;
  const utc = new Date(`${retiresOn}T00:00:00.000Z`);
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === retiresOn;
}

export function panelCapabilities(raw: unknown, today = new Date().toISOString().slice(0, 10)) {
  const status = parseGflowStatus(raw);
  // parseGflowStatus checks the nested families. Defaults are preview-only:
  // no renderer fallback, missing catalog or unready CLI can authorize a POST.
  const catalog = status?.models as Catalog | undefined;
  const defaultVideo = catalog?.video.defaultModel;
  const validLimits = catalog?.video.models.every(validVideoLimits)
    && (!defaultVideo || typeof defaultVideo === 'string' || validVideoLimits(defaultVideo));
  const videos = videoModels.flatMap(name => {
    const model = catalog?.video.models.find(m => m.aliases.includes(name));
    if (catalog && (!model || (model.retiresOn && model.retiresOn <= today))) return [];
    const durations = (name === videoModels[0] ? omniDurations : [4, 6, 8])
      .filter(d => !catalog || model?.durations?.includes(d));
    return durations.length ? [{ name, durations, supportsReference: (model?.refCap ?? 0) > 0 }] : [];
  });
  return {
    ready: !!(isGflowReady(status) && status?.configured && validLimits),
    status, videos,
    images: imageModels.filter(name => !catalog || catalog.image.models.some(m => m.aliases.includes(name))),
    videoRatios: videoRatios.filter(r => !catalog || catalog.video.aspects.includes(r)),
    imageRatios: imageRatios.filter(r => !catalog || catalog.image.aspects.includes(r)),
  };
}
export type PanelCapabilities = ReturnType<typeof panelCapabilities>;

export interface GenerationDraft {
  mode: GenerationMode;
  prompt: string;
  videoModel: string;
  imageModel: string;
  videoRatio: string;
  imageRatio: string;
  duration: number;
  initial: string;
  end: string;
  imageRole: 'initial' | 'reference';
  reference: string;
  maxCredits: number;
  revision: number;
  approved: boolean;
}
export const initialDraft: GenerationDraft = {
  mode: 'text', prompt: '', videoModel: videoModels[0], imageModel: imageModels[0],
  videoRatio: '9:16', imageRatio: '9:16', duration: 5, initial: '', end: '',
  imageRole: 'initial', reference: '', maxCredits: 30, revision: 0, approved: false,
};
export type DraftEdit = Partial<Omit<GenerationDraft, 'approved' | 'revision'>>;

export function modelChoices(mode: GenerationMode, cap: PanelCapabilities) {
  if (mode === 'broll') return cap.images;
  return cap.videos.filter(m => mode !== 'frames' || (m.name === 'omni-1.2-flash' && m.durations.some(d => d <= 10)))
    .map(m => m.name);
}
export function allowedMode(mode: GenerationMode, cap: PanelCapabilities) {
  return !!(modelChoices(mode, cap).length && (mode === 'broll' ? cap.imageRatios : cap.videoRatios).length);
}
export function durationChoices(d: GenerationDraft, cap: PanelCapabilities) {
  return cap.videos.find(v => v.name === d.videoModel)?.durations
    .filter(s => !(d.mode === 'frames' && d.end) || s <= 10) ?? [];
}
const pick = (value: string, allowed: string[]) => allowed.includes(value) ? value : allowed[0] ?? '';

export function reconcileDraft(draft: GenerationDraft, cap: PanelCapabilities): GenerationDraft {
  const mode = allowedMode(draft.mode, cap) ? draft.mode : modes.find(m => allowedMode(m, cap)) ?? draft.mode;
  const d = { ...draft, mode,
    videoModel: pick(draft.videoModel, modelChoices(mode === 'frames' ? mode : 'text', cap)),
    imageModel: pick(draft.imageModel, cap.images), videoRatio: pick(draft.videoRatio, cap.videoRatios),
    imageRatio: pick(draft.imageRatio, cap.imageRatios),
  };
  const durations = durationChoices(d, cap);
  if (!cap.videos.find(m => m.name === d.videoModel)?.supportsReference) d.imageRole = 'initial';
  if (durations.length && !durations.includes(d.duration)) {
    d.duration = durations.reduce((a, b) => Math.abs(b - d.duration) < Math.abs(a - d.duration) ? b : a);
  }
  return d;
}
export function editDraft(draft: GenerationDraft, patch: DraftEdit, cap: PanelCapabilities) {
  return reconcileDraft({ ...draft, ...patch, approved: false, revision: draft.revision + 1 }, cap);
}

export function poolImages(assets: readonly MediaAsset[], offline?: ReadonlySet<string>) {
  return assets.filter(a => a.kind === 'image' && !offline?.has(a.id) && /^\/media\/uploads\/[^/\\?#]+$/.test(a.src));
}
export function panelRequest(d: GenerationDraft, cap: PanelCapabilities, projectId: string, images: readonly MediaAsset[]) {
  if (!cap.ready || !/^[\w.:-]{1,180}$/.test(projectId) || !d.prompt.trim() || d.prompt.includes('\0')
    || !allowedMode(d.mode, cap)) return null;
  const base = { model: 'gflow', projectId, prompt: d.prompt, count: 1 };
  if (d.mode === 'broll') return cap.images.includes(d.imageModel) && cap.imageRatios.includes(d.imageRatio)
    ? { route: '/generate/image', body: { ...base, gflowModel: d.imageModel, aspectRatio: d.imageRatio } } : null;
  if (!modelChoices(d.mode, cap).includes(d.videoModel) || !durationChoices(d, cap).includes(d.duration)
    || !cap.videoRatios.includes(d.videoRatio) || !Number.isSafeInteger(d.maxCredits) || d.maxCredits <= 0) return null;
  const firstFramePath = images.find(a => a.id === d.initial)?.src;
  const lastFramePath = images.find(a => a.id === d.end)?.src;
  const useReference = d.mode === 'imageVideo' && d.imageRole === 'reference';
  const ref = images.find(a => a.id === d.reference)?.src;
  if (useReference && (!ref || !cap.videos.find(m => m.name === d.videoModel)?.supportsReference)) return null;
  if ((!useReference && d.mode !== 'text' && !firstFramePath) || (d.mode === 'frames' && !lastFramePath)) return null;
  return { route: '/generate/video', body: { ...base, gflowModel: d.videoModel,
    gflowMode: d.mode === 'text' ? 't2v' : useReference ? 'r2v' : 'i2v',
    ratio: d.videoRatio, durationSeconds: d.duration, maxCredits: d.maxCredits,
    ...(useReference ? { refImagePaths: [ref] } : d.mode !== 'text' ? { firstFramePath } : {}),
    ...(d.mode === 'frames' && { lastFramePath }),
  } };
}
