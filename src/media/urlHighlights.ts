import type { MediaAsset } from '../editor/types';
import { t } from '../i18n/locale';
import type { YtDlpCookieMode } from '../../shared/yt-dlp';
import type {
  HighlightPadPreset, VideoHighlightCandidate, VideoHighlightsResponse,
} from '../../shared/yt-highlights';
import { importMediaFromUrl } from './urlImport';

export async function fetchVideoHighlights(input: {
  readonly url: string;
  readonly cookieMode: YtDlpCookieMode;
  readonly preset: HighlightPadPreset;
  readonly maxResults?: number;
}): Promise<VideoHighlightsResponse> {
  const response = await fetch('/api/ytdlp/highlights', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: input.url.trim(),
      cookieMode: input.cookieMode,
      padBeforeSeconds: input.preset.beforeSeconds,
      padAfterSeconds: input.preset.afterSeconds,
      ...(input.maxResults ? { maxResults: input.maxResults } : {}),
    }),
  });
  const body = (await response.json().catch(() => ({}))) as VideoHighlightsResponse;
  if (!response.ok || body.ok !== true) {
    throw new Error(highlightFailureMessage(body, response.status));
  }
  return body;
}

export function highlightFailureMessage(body: VideoHighlightsResponse, status: number): string {
  switch (body.code) {
    case 'no_lightweight_signals':
      return t('该视频没有热力图、聊天回放或字幕，无法自动定位高光。');
    case 'auth_setup_required':
    case 'members_only':
    case 'sign_in_required':
    case 'cookie_auth_required':
      return t('需要登录：安装 Firefox 并登录 YouTube 一次，或上传 cookies.txt 后重试。');
    default:
      return body.error || t('扫描失败：{error}', { error: `HTTP ${status}` });
  }
}

export async function importHighlightSection(input: {
  readonly url: string;
  readonly candidate: Pick<VideoHighlightCandidate, 'startTime' | 'endTime'>;
  readonly fps: number;
  readonly cookieMode: YtDlpCookieMode;
  readonly name?: string;
}): Promise<MediaAsset> {
  return importMediaFromUrl({
    url: input.url.trim(),
    startTime: input.candidate.startTime,
    endTime: input.candidate.endTime,
    fps: input.fps,
    name: input.name,
    cookieMode: input.cookieMode,
  });
}
