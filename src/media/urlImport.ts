import type { MediaAsset } from '../editor/types';
import type { ProbeResult } from '../../shared/media-probe';
import { mediaKindFromImport, normalizeRange, type YtDlpCookieMode } from '../../shared/yt-dlp';
import { t } from '../i18n/locale';

const IMAGE_SECONDS = 3;
const CLIP_SECONDS = 5;

export interface UrlImportResponse {
  ok?: boolean;
  path?: string;
  filename?: string;
  contentType?: string;
  probe?: ProbeResult;
  error?: string;
  code?: string;
}

export interface UrlImportInput {
  url: string;
  startTime?: string;
  endTime?: string;
  fps: number;
  name?: string;
  cookieMode?: YtDlpCookieMode;
}

const newId = (): string =>
  (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `a_${Date.now()}`;

export function mediaAssetFromUrlImport(
  body: UrlImportResponse,
  fps: number,
  fallbackName?: string,
): MediaAsset {
  if (!body.path || !body.path.startsWith('/media/')) {
    throw new Error(t('服务器没有返回素材保存路径，请重试'));
  }
  const filename = body.filename?.trim() || 'remote-media';
  const kind = mediaKindFromImport(body.contentType, filename);
  const probeSeconds = body.probe?.durationSeconds;
  const seconds = typeof probeSeconds === 'number' && probeSeconds > 0
    ? probeSeconds
    : kind === 'image' ? IMAGE_SECONDS : CLIP_SECONDS;
  return {
    id: newId(),
    name: fallbackName?.trim() || filename,
    sourceFilename: filename,
    kind,
    src: body.path,
    durationInFrames: Math.max(1, Math.round(seconds * fps)),
    width: body.probe?.width,
    height: body.probe?.height,
  };
}

export async function importMediaFromUrl(input: UrlImportInput): Promise<MediaAsset> {
  const range = normalizeRange(input.startTime, input.endTime);
  if (range.error) throw new Error(t('开始和结束时间必须同时填写，且结束时间要晚于开始时间。'));
  const response = await fetch('/api/import-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: input.url.trim(),
      ...(input.name ? { name: input.name } : {}),
      ...(range.range ? { startTime: input.startTime, endTime: input.endTime } : {}),
      cookieMode: input.cookieMode ?? 'auto',
    }),
  });
  const body = (await response.json().catch(() => ({}))) as UrlImportResponse;
  if (!response.ok || body.ok === false || !body.path) {
    throw new Error(importFailureMessage(body, response.status));
  }
  return mediaAssetFromUrlImport(body, input.fps, input.name);
}

function importFailureMessage(body: UrlImportResponse, status: number): string {
  switch (body.code) {
    case 'members_only':
      return t('该视频仅限频道会员观看。选择“自动”，并在 Firefox 登录或上传 cookies.txt 后会自动重试。');
    case 'sign_in_required':
      return t('YouTube 要求登录或验证。请在 Firefox 登录一次，或上传 cookies.txt 后用“自动”模式重试。');
    case 'cookie_auth_required':
      return t('浏览器 Cookie 无法读取。请上传 cookies.txt，或改用 Firefox 登录。');
    case 'auth_setup_required':
      return t('该视频需要会员或登录。请安装 Firefox 并登录 YouTube 一次，或上传 cookies.txt；之后会自动重试。');
    default:
      if (status === 400 && /No cookies\.txt/i.test(body.error ?? '')) {
        return t('请先上传 cookies.txt，或改用 Firefox 登录。');
      }
      return body.error || t('下载失败（{status}）', { status });
  }
}
