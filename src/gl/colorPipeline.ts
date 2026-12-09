/** Player and export both upload DOM media as sRGB bytes without browser conversion. */
export const GL_COLOR_PIPELINE = Object.freeze({
  texture: 'srgb',
  framebuffer: 'srgb',
  unpackConversion: 'none',
} as const);

export type ColorPipeline = 'srgb-legacy' | 'linear-f32';
export const normalizeColorPipeline = (value: unknown): ColorPipeline =>
  value === 'linear-f32' ? value : 'srgb-legacy';

export function projectColorPipeline(project?: object) {
  return normalizeColorPipeline(project && 'colorPipeline' in project ? project.colorPipeline : undefined);
}

/** Probe once per browser realm, not once per frame, and never allocate a
 * context while rendering legacy projects. */
let halfFloat: boolean | undefined;
export function effectiveColorPipeline(requested: ColorPipeline): ColorPipeline {
  if (requested !== 'linear-f32' || typeof document === 'undefined') return 'srgb-legacy';
  if (halfFloat === undefined) {
    const gl = document.createElement('canvas').getContext('webgl2');
    halfFloat = !!gl?.getExtension('EXT_color_buffer_half_float');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
  return halfFloat ? requested : 'srgb-legacy';
}
