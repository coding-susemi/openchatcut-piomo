// Browser-safe: the UI and the server parse the same highlight range.

export interface YtDlpRange {
  readonly startSeconds: number;
  readonly endSeconds: number;
}

export type YtDlpRangeResult =
  | { readonly range: YtDlpRange | null; readonly error?: never }
  | { readonly range?: never; readonly error: string };

const VIDEO_PAGE_HOSTS = new Set([
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'm.youtube.com',
  'music.youtube.com',
  'vimeo.com',
  'dailymotion.com',
  'twitch.tv',
  'tiktok.com',
  'instagram.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'bilibili.com',
  'nicovideo.jp',
  'soundcloud.com',
  'bandcamp.com',
]);

function hostOf(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return null;
  }
}

export function isVideoPageHost(url: string): boolean {
  const host = hostOf(url);
  if (!host) return false;
  for (const known of VIDEO_PAGE_HOSTS) {
    if (host === known || host.endsWith(`.${known}`)) return true;
  }
  return false;
}

/** Accepts decimal seconds, mm:ss, and hh:mm:ss. */
export function parseTimecode(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds : null;
  }
  const parts = value.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((part) => /^\d+(?:\.\d+)?$/.test(part))) return null;
  const numbers = parts.map(Number);
  const seconds = numbers.pop()!;
  const minutes = numbers.pop()!;
  if (seconds >= 60 || minutes >= 60) return null;
  const hours = numbers.length ? numbers[0]! : 0;
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

export function normalizeRange(startRaw: unknown, endRaw: unknown): YtDlpRangeResult {
  const startText = typeof startRaw === 'string' ? startRaw.trim() : startRaw;
  const endText = typeof endRaw === 'string' ? endRaw.trim() : endRaw;
  const hasStart = startText !== undefined && startText !== null && startText !== '';
  const hasEnd = endText !== undefined && endText !== null && endText !== '';
  if (!hasStart && !hasEnd) return { range: null };
  if (!hasStart || !hasEnd) return { error: 'startTime and endTime must be provided together' };
  const startSeconds = parseTimecode(startText);
  const endSeconds = parseTimecode(endText);
  if (startSeconds === null) return { error: `invalid startTime: ${String(startText)}` };
  if (endSeconds === null) return { error: `invalid endTime: ${String(endText)}` };
  if (endSeconds <= startSeconds) return { error: 'endTime must be later than startTime' };
  return { range: { startSeconds, endSeconds } };
}

function formatSectionTime(seconds: number): string {
  const whole = Math.floor(seconds);
  const fraction = seconds - whole;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const fractionText = fraction > 0 ? fraction.toFixed(3).slice(1) : '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${hours}:${pad(minutes)}:${pad(secs)}${fractionText}`;
}

export function formatYtDlpSection(range: YtDlpRange): string {
  return `*${formatSectionTime(range.startSeconds)}-${formatSectionTime(range.endSeconds)}`;
}

export interface YtDlpArgsInput {
  readonly url: string;
  readonly outputTemplate: string;
  readonly ffmpegPath: string;
  readonly range?: YtDlpRange | null;
  readonly proxyUrl?: string | null;
}

export function buildYtDlpArgs(input: YtDlpArgsInput): string[] {
  const args = [
    '--no-playlist',
    '--no-part',
    '--no-mtime',
    '--newline',
    '--no-warnings',
    '--windows-filenames',
    '--merge-output-format', 'mp4',
    '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
    '-o', input.outputTemplate,
    '--ffmpeg-location', input.ffmpegPath,
  ];
  if (input.proxyUrl) args.push('--proxy', input.proxyUrl);
  if (input.range) {
    args.push('--download-sections', formatYtDlpSection(input.range));
    args.push('--force-keyframes-at-cuts');
  }
  args.push('--', input.url);
  return args;
}

export function mediaKindFromImport(
  contentType: string | null | undefined,
  filename: string | null | undefined,
): 'video' | 'audio' | 'image' {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('image/')) return 'image';
  const extension = (filename ?? '').split('?')[0].split('#')[0].split('.').pop()?.toLowerCase() ?? '';
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'aif', 'aiff', 'wma'].includes(extension)) return 'audio';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'svg', 'avif'].includes(extension)) return 'image';
  return 'video';
}
