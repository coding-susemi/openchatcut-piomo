import { stripVTControlCharacters } from 'node:util';

export type GflowJsonResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: 'missing_json' | 'invalid_json' | 'truncated_json' | 'output_too_large' | 'invalid_shape' };

// The process runner already retains at most a 1 MiB tail per stream.
const MAX_OUTPUT_LENGTH = 1024 * 1024;

const jsonWhitespace = (char: string) => char === ' ' || char === '\t' || char === '\r' || char === '\n';

/** Extract the final object/array, not an earlier log record or an inner fragment. */
export function parseJsonTail(stdout: string): GflowJsonResult<unknown> {
  if (stdout.length > MAX_OUTPUT_LENGTH) return { ok: false, error: 'output_too_large' };
  const text = stripVTControlCharacters(stdout).replace(/^\uFEFF/, '');
  let end = text.length;
  while (end > 0 && jsonWhitespace(text.charAt(end - 1))) end--;
  if (!end) return { ok: false, error: 'missing_json' };

  const logTag = /\[(?:INFO|WARN|ERROR|DEBUG|TRACE)\]/y;
  const closings: string[] = [];
  let start = -1;
  let inProseQuote = false;
  let proseEscaped = false;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < end; i++) {
    const char = text[i];
    if (!closings.length) {
      if (inProseQuote) {
        if (proseEscaped) proseEscaped = false;
        else if (char === '\\') proseEscaped = true;
        else if (char === '"') inProseQuote = false;
        continue;
      }
      if (char === '"') {
        inProseQuote = true;
        continue;
      }
      if (char !== '{' && char !== '[') continue;
      if (char === '[') {
        logTag.lastIndex = i;
        if (logTag.test(text)) {
          i = logTag.lastIndex - 1;
          continue;
        }
      }
      start = i;
      closings.push(char === '{' ? '}' : ']');
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      closings.push(char === '{' ? '}' : ']');
    } else if (char === closings[closings.length - 1]) {
      // Non-matching closers can be part of log prose, e.g. [A-Z}].
      // JSON.parse still rejects them if this candidate reaches EOF.
      closings.pop();
      if (!closings.length && i === end - 1) {
        try {
          const value: unknown = JSON.parse(text.slice(start, end), (key, item: unknown) =>
            key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : item);
          return { ok: true, value };
        } catch {
          return { ok: false, error: 'invalid_json' };
        }
      }
    }
  }
  return { ok: false, error: closings.length ? 'truncated_json' : 'invalid_json' };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

export function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveInteger(value: unknown): value is number {
  return isNonnegativeInteger(value) && value > 0;
}

function isHttpUrl(value: unknown): value is string {
  if (!isText(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export interface GflowCreditsUser {
  readonly credits: number;
  readonly as_of?: string;
}

export interface GflowImageResult {
  readonly status: 'ok';
  readonly images: readonly {
    readonly media_name: string;
    readonly local_path: string;
    readonly fife_url: string;
  }[];
}

export interface GflowVideoResult {
  readonly status: 'ok';
  readonly succeeded: true;
  readonly media_id: string;
  readonly local_path: string;
  readonly quoted_credits?: number;
}

const MEDIA_STATES = ['generated', 'still_running', 'failed', 'unknown', 'not_found_on_flow'] as const;
type MediaState = typeof MEDIA_STATES[number];

export interface GflowDataMedia {
  readonly media_id: string;
  readonly state: MediaState;
  readonly local_files: readonly string[];
}

export interface GflowDataDownload {
  readonly media_id: string;
  readonly path: string;
  readonly bytes: number;
}

// Shapes pinned to gflow 0.115.0: json_output.py, cli_data.py, services/credits.py.
// Project only the fields consumed by OpenChatCut, never merge external objects.
export function checkCreditsUser(value: unknown): GflowCreditsUser | null {
  if (!isRecord(value) || ('status' in value && value.status !== 'ok')
    || ('authenticated' in value && value.authenticated !== true) || !isNonnegativeInteger(value.credits)
    || (value.as_of !== undefined && !isText(value.as_of))) return null;
  return { credits: value.credits, ...(value.as_of !== undefined ? { as_of: value.as_of } : {}) };
}

export function checkImageResult(value: unknown): GflowImageResult | null {
  if (!isRecord(value) || value.status !== 'ok' || (value.partial !== undefined && value.partial !== false)
    || !Array.isArray(value.images) || !value.images.length) return null;
  const images: GflowImageResult['images'][number][] = [];
  for (const image of value.images as unknown[]) {
    if (!isRecord(image) || !isText(image.media_name) || !isText(image.local_path) || !isHttpUrl(image.fife_url)) {
      return null;
    }
    images.push({ media_name: image.media_name, local_path: image.local_path, fife_url: image.fife_url });
  }
  return { status: 'ok', images };
}

export function checkVideoResult(value: unknown): GflowVideoResult | null {
  if (!isRecord(value) || value.status !== 'ok' || value.succeeded !== true
    || !isText(value.media_id) || !isText(value.local_path)
    || (value.quoted_credits !== undefined && !isNonnegativeInteger(value.quoted_credits))) return null;
  return {
    status: 'ok', succeeded: true, media_id: value.media_id, local_path: value.local_path,
    ...(value.quoted_credits !== undefined ? { quoted_credits: value.quoted_credits } : {}),
  };
}

export function checkDataMedia(value: unknown): GflowDataMedia | null {
  if (!isRecord(value) || ('status' in value && value.status !== 'ok') || !isText(value.media_id)
    || !isMediaState(value.state) || !Array.isArray(value.local_files)
    || !value.local_files.every(isText)) return null;
  return { media_id: value.media_id, state: value.state, local_files: [...value.local_files] };
}

function isMediaState(value: unknown): value is MediaState {
  return MEDIA_STATES.some((state) => value === state);
}

export function checkDataDownload(value: unknown): GflowDataDownload | null {
  if (!isRecord(value) || ('status' in value && value.status !== 'ok')
    || !isText(value.media_id) || !isText(value.path) || !isPositiveInteger(value.bytes)) return null;
  return { media_id: value.media_id, path: value.path, bytes: value.bytes };
}

export function parseGflowJson<T>(stdout: string, check: (value: unknown) => T | null): GflowJsonResult<T> {
  const parsed = parseJsonTail(stdout);
  if (!parsed.ok) return parsed;
  const value = check(parsed.value);
  return value === null ? { ok: false, error: 'invalid_shape' } : { ok: true, value };
}

