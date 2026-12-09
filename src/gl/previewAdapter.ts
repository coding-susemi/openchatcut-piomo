import { GLSL_TRANSITION_TYPES } from '../editor/types';
import type { TransitionItem } from '../editor/types';
import type { ColorPipeline } from './colorPipeline';

export type SelectedPreviewKind = 'effect' | 'transition';
/** Stable cached-preview intent. Transient selection/readiness is not a cache input. */
export type PreviewAdapterMode = 'player' | 'render';
export type SelectedPreviewAdapter = 'gl-effect' | 'gl-transition' | 'css-transition' | 'source-fallback';
export type SelectedPreviewPhase = 'waiting' | 'ready' | 'fallback' | 'inactive';
export type SelectedPreviewFallbackReason =
  | 'media-loading'
  | 'missing-shader'
  | 'shader-error'
  | 'unsupported-media'
  | 'unsupported-transition'
  | 'webgl-unavailable';

export interface SelectedPreviewStatus {
  kind: SelectedPreviewKind;
  targetId: string;
  adapter: SelectedPreviewAdapter;
  phase: SelectedPreviewPhase;
  fallbackReason?: SelectedPreviewFallbackReason;
}

export function staticPreviewFallbackStatus(input: {
  kind: SelectedPreviewKind;
  targetId: string;
  adapter: SelectedPreviewAdapter;
  fallbackReason?: SelectedPreviewFallbackReason;
}): SelectedPreviewStatus | null {
  if (!input.fallbackReason) return null;
  return { ...input, phase: 'fallback' };
}

export type SelectedPreviewStatusListener = (status: SelectedPreviewStatus) => void;

export interface TransitionPreviewAdapterPlan {
  adapter: 'gl-transition' | 'css-transition';
  fidelity: 'exact' | 'approximate';
  /** Deterministic output while media/GL is not ready or the runtime fails. */
  fallbackAdapter: 'css-transition';
  fallbackReason?: SelectedPreviewFallbackReason;
}

export function selectTransitionPreviewAdapter(input: {
  mode: PreviewAdapterMode;
  colorPipeline?: ColorPipeline;
  selected: boolean;
  type: TransitionItem['type'];
  texturable: boolean;
  hasShader: boolean;
}): TransitionPreviewAdapterPlan {
  const linear = input.colorPipeline === 'linear-f32';
  const glDeclared = GLSL_TRANSITION_TYPES.has(input.type) || (linear && input.type === 'cross-dissolve');
  if (glDeclared && input.texturable && input.hasShader && (linear || input.mode === 'render' || input.selected)) {
    return { adapter: 'gl-transition', fidelity: 'exact', fallbackAdapter: 'css-transition' };
  }
  if (!glDeclared) {
    return { adapter: 'css-transition', fidelity: 'approximate', fallbackAdapter: 'css-transition', fallbackReason: 'unsupported-transition' };
  }
  if (!input.hasShader) {
    return { adapter: 'css-transition', fidelity: 'approximate', fallbackAdapter: 'css-transition', fallbackReason: 'missing-shader' };
  }
  if (!input.texturable) {
    return { adapter: 'css-transition', fidelity: 'approximate', fallbackAdapter: 'css-transition', fallbackReason: 'unsupported-media' };
  }
  // Non-selected Player transitions retain the existing low-cost CSS path. The
  // selected transition is the explicit fidelity boundary and uses real GL.
  return { adapter: 'css-transition', fidelity: 'approximate', fallbackAdapter: 'css-transition' };
}

export interface GlTransitionPresentation {
  showFallback: boolean;
  showGl: boolean;
}

/** Exactly one visual adapter is authoritative for a transition frame. */
export function glTransitionPresentation(frameReady: boolean): GlTransitionPresentation {
  return frameReady
    ? { showFallback: false, showGl: true }
    : { showFallback: true, showGl: false };
}

export interface EffectPreviewAdapterPlan {
  adapter: 'gl-effect' | 'source-fallback';
  fidelity: 'exact' | 'fallback';
  fallbackReason?: SelectedPreviewFallbackReason;
}

export function selectEffectPreviewAdapter(input: {
  declared: boolean;
  texturable: boolean;
}): EffectPreviewAdapterPlan {
  if (input.declared && input.texturable) return { adapter: 'gl-effect', fidelity: 'exact' };
  return {
    adapter: 'source-fallback',
    fidelity: 'fallback',
    fallbackReason: input.texturable ? 'missing-shader' : 'unsupported-media',
  };
}

export function staticEffectPreviewStatus(input: {
  targetId: string;
  effects: readonly { assetId: string }[];
  registeredEffects: Readonly<Record<string, unknown>>;
  texturable: boolean;
}): SelectedPreviewStatus | null {
  if (input.effects.length === 0) return null;
  const adapter = selectEffectPreviewAdapter({
    declared: input.effects.every(({ assetId }) => Object.prototype.hasOwnProperty.call(input.registeredEffects, assetId)),
    texturable: input.texturable,
  });
  return staticPreviewFallbackStatus({
    kind: 'effect',
    targetId: input.targetId,
    adapter: adapter.adapter,
    fallbackReason: adapter.fallbackReason,
  });
}

export function glPreviewFailureReason(error: unknown): SelectedPreviewFallbackReason {
  const message = error instanceof Error ? error.message : String(error);
  return /webgl2?\s+(?:is\s+)?not available|webgl.*(?:unavailable|context lost)/i.test(message)
    ? 'webgl-unavailable'
    : 'shader-error';
}
