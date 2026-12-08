import { useEffect, useState, type FormEvent } from 'react';
import type { MediaAsset } from '../editor/types';
import { useT } from '../i18n/locale';
import { isYtDlpCookieMode, YT_DLP_COOKIES_MAX_BYTES, type YtDlpCookieMode } from '../../shared/yt-dlp';
import { importMediaFromUrl } from './urlImport';
import { UrlHighlightFinder } from './UrlHighlightFinder';

interface UrlImportDialogProps {
  fps: number;
  onClose: () => void;
  onImported: (asset: MediaAsset) => void;
}

interface CookieStatus {
  hasCookiesFile: boolean;
  hasFirefoxProfile: boolean;
  lineCount?: number;
}

const COOKIE_MODE_KEY = 'cc.urlImport.cookieMode';

function storedCookieMode(): YtDlpCookieMode {
  try {
    const raw = localStorage.getItem(COOKIE_MODE_KEY);
    return isYtDlpCookieMode(raw) ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

function rememberCookieMode(mode: YtDlpCookieMode): void {
  try {
    localStorage.setItem(COOKIE_MODE_KEY, mode);
  } catch {
    // Private mode / storage disabled: the choice just does not persist.
  }
}

async function fetchCookieStatus(): Promise<CookieStatus> {
  const response = await fetch('/api/ytdlp/cookies');
  const body = (await response.json().catch(() => ({}))) as {
    hasCookiesFile?: unknown; hasFirefoxProfile?: unknown; lineCount?: unknown; error?: string;
  };
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return {
    hasCookiesFile: body.hasCookiesFile === true,
    hasFirefoxProfile: body.hasFirefoxProfile === true,
    lineCount: typeof body.lineCount === 'number' ? body.lineCount : undefined,
  };
}

export function UrlImportDialog({ fps, onClose, onImported }: UrlImportDialogProps) {
  const t = useT();
  const [url, setUrl] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [busy, setBusy] = useState(false);
  const [engineBusy, setEngineBusy] = useState(false);
  const [cookieMode, setCookieMode] = useState<YtDlpCookieMode>(storedCookieMode);
  const [cookieStatus, setCookieStatus] = useState<CookieStatus | null>(null);
  const [cookieBusy, setCookieBusy] = useState(false);
  const [cookieNote, setCookieNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [engineNote, setEngineNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void fetchCookieStatus()
      .then((status) => { if (alive) setCookieStatus(status); })
      .catch(() => { if (alive) setCookieStatus({ hasCookiesFile: false, hasFirefoxProfile: false }); });
    return () => { alive = false; };
  }, []);

  const chooseCookieMode = (mode: YtDlpCookieMode) => {
    setCookieMode(mode);
    rememberCookieMode(mode);
    setCookieNote(null);
    setError(null);
  };

  const uploadCookies = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > YT_DLP_COOKIES_MAX_BYTES) {
      setError(t('文件过大（最大 512 KiB）'));
      return;
    }
    setCookieBusy(true);
    setError(null);
    setCookieNote(null);
    try {
      const content = await file.text();
      const response = await fetch('/api/ytdlp/cookies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean; lineCount?: number; error?: string;
      };
      if (!response.ok || body.ok === false) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      const lineCount = typeof body.lineCount === 'number' ? body.lineCount : 0;
      setCookieStatus((current) => ({
        hasCookiesFile: true,
        hasFirefoxProfile: current?.hasFirefoxProfile ?? false,
        lineCount,
      }));
    } catch (reason) {
      setError(t('cookies.txt 保存失败：{error}', {
        error: reason instanceof Error ? reason.message : String(reason),
      }));
      void fetchCookieStatus().then(setCookieStatus).catch(() => undefined);
    } finally {
      setCookieBusy(false);
    }
  };

  const clearCookies = async () => {
    if (cookieBusy) return;
    setCookieBusy(true);
    setError(null);
    setCookieNote(null);
    try {
      const response = await fetch('/api/ytdlp/cookies', { method: 'DELETE' });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || body.ok === false) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      setCookieStatus((current) => ({
        hasCookiesFile: false,
        hasFirefoxProfile: current?.hasFirefoxProfile ?? false,
      }));
      setCookieNote(t('cookies.txt 已删除'));
    } catch (reason) {
      setError(t('cookies.txt 删除失败：{error}', {
        error: reason instanceof Error ? reason.message : String(reason),
      }));
    } finally {
      setCookieBusy(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = url.trim();
    if (!value || busy || cookieBusy) return;
    if (cookieMode === 'cookies-file' && cookieStatus && !cookieStatus.hasCookiesFile) {
      setError(t('请先上传 cookies.txt，或改用 Firefox 登录。'));
      return;
    }
    setBusy(true);
    setError(null);
    setEngineNote(null);
    setCookieNote(null);
    try {
      const asset = await importMediaFromUrl({
        url: value,
        startTime: startTime.trim() || undefined,
        endTime: endTime.trim() || undefined,
        fps,
        cookieMode,
      });
      onImported(asset);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('下载失败'));
    } finally {
      setBusy(false);
    }
  };

  const updateEngine = async () => {
    if (engineBusy || busy) return;
    setEngineBusy(true);
    setError(null);
    setEngineNote(null);
    try {
      const response = await fetch('/api/ytdlp/update', { method: 'POST' });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean; version?: string | null; message?: string;
      };
      if (body.ok) {
        setEngineNote(body.version ? t('yt-dlp 已更新到 {version}', { version: body.version }) : t('yt-dlp 已是最新版本'));
      } else {
        setError(t('yt-dlp 更新失败：{error}', { error: body.message || `HTTP ${response.status}` }));
      }
    } catch (reason) {
      setError(t('yt-dlp 更新失败：{error}', { error: reason instanceof Error ? reason.message : String(reason) }));
    } finally {
      setEngineBusy(false);
    }
  };

  return <div
    className="cc-modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={t('从 URL 导入')}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !busy && !engineBusy && !cookieBusy) {
        event.preventDefault();
        onClose();
      }
    }}
  >
    <form className="cc-modal cc-url-import-dialog" onSubmit={submit}>
      <strong>{t('从 URL 导入')}</strong>
      <span className="cc-url-import-hint">{t('粘贴 YouTube 或其他视频页面链接，可只下载一个高亮片段。')}</span>
      <label className="cc-url-import-field">
        <span>{t('媒体 URL')}</span>
        <input
          autoFocus
          required
          type="url"
          value={url}
          placeholder="https://www.youtube.com/watch?v=…"
          onChange={(event) => setUrl(event.target.value)}
        />
      </label>
      <div className="cc-url-import-range">
        <label className="cc-url-import-field">
          <span>{t('开始时间')}</span>
          <input value={startTime} placeholder={t('例如 12:30')} onChange={(event) => setStartTime(event.target.value)} />
        </label>
        <label className="cc-url-import-field">
          <span>{t('结束时间')}</span>
          <input value={endTime} placeholder={t('例如 14:00')} onChange={(event) => setEndTime(event.target.value)} />
        </label>
      </div>
      <span className="cc-url-import-hint">{t('时间格式：12:30 或 1:02:03；都留空则下载完整视频。')}</span>
      <UrlHighlightFinder
        url={url}
        fps={fps}
        cookieMode={cookieMode}
        onImported={onImported}
        onFillRange={(start, end) => {
          setStartTime(start);
          setEndTime(end);
          setError(null);
        }}
      />
      <section className="cc-url-import-auth" aria-label={t('认证 / 会员专属视频（可选）')}>
        <div className="cc-url-import-auth-head">
          <strong>{t('认证 / 会员专属视频（可选）')}</strong>
          <select
            value={cookieMode}
            aria-label={t('认证方式')}
            disabled={busy || cookieBusy}
            onChange={(event) => {
              if (isYtDlpCookieMode(event.target.value)) chooseCookieMode(event.target.value);
            }}
          >
            <option value="auto">{t('自动（公开优先，失败时用 Firefox 或 cookies.txt）')}</option>
            <option value="none">{t('无（公开视频）')}</option>
            <option value="firefox">{t('使用 Firefox 登录')}</option>
            <option value="cookies-file">{t('Cookie 文件（.txt）')}</option>
          </select>
        </div>
        {cookieMode !== 'none' && cookieMode !== 'cookies-file' && (
          <div className="cc-url-import-auth-file">
            <span className={cookieStatus?.hasFirefoxProfile ? 'cc-url-import-auth-ok' : undefined}>
              {cookieStatus?.hasFirefoxProfile
                ? t('已检测到 Firefox 配置文件（会员视频将自动使用）')
                : t('未检测到 Firefox 配置文件')}
            </span>
            {cookieStatus?.hasCookiesFile && (
              <span className="cc-url-import-auth-ok">
                {t('cookies.txt 已保存（{n} 行）', { n: cookieStatus.lineCount ?? 0 })}
              </span>
            )}
          </div>
        )}
        {cookieMode === 'cookies-file' && (
          <div className="cc-url-import-auth-file">
            <span className={cookieStatus?.hasCookiesFile ? 'cc-url-import-auth-ok' : undefined}>
              {cookieStatus?.hasCookiesFile
                ? t('cookies.txt 已保存（{n} 行）', { n: cookieStatus.lineCount ?? 0 })
                : t('未上传 cookies.txt')}
            </span>
            <label className="cc-url-import-auth-upload">
              <input
                type="file"
                accept=".txt,text/plain"
                disabled={busy || cookieBusy}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  void uploadCookies(file);
                }}
              />
              <span>{cookieBusy ? t('保存中…') : t('读取 cookies.txt')}</span>
            </label>
            {cookieStatus?.hasCookiesFile && (
              <button type="button" disabled={busy || cookieBusy} onClick={() => void clearCookies()}>
                {t('删除')}
              </button>
            )}
          </div>
        )}
        {cookieMode !== 'none' && (
          <span className="cc-url-import-auth-tip">
            {t('Chrome/Edge 的 Cookie 受 Windows DPAPI 加密锁定，无法直接读取；请用浏览器扩展「Get cookies.txt LOCALLY」导出，或先在 Firefox 登录一次。')}
          </span>
        )}
        {cookieMode === 'auto' && cookieStatus && !cookieStatus.hasCookiesFile && !cookieStatus.hasFirefoxProfile && (
          <span className="cc-url-import-auth-tip">
            {t('会员/登录专属视频需要先登录：安装 Firefox 并登录 YouTube 一次，或上传 cookies.txt，之后会自动重试。')}
          </span>
        )}
      </section>
      {error && <div className="cc-media-error" role="alert">{error}</div>}
      {cookieNote && <div className="cc-url-import-hint" role="status">{cookieNote}</div>}
      {engineNote && <div className="cc-url-import-hint" role="status">{engineNote}</div>}
      <div className="cc-url-import-actions">
        <button
          type="button"
          className="cc-url-import-engine"
          disabled={busy || engineBusy || cookieBusy}
          onClick={() => void updateEngine()}
        >
          {engineBusy ? t('正在更新 yt-dlp…') : t('更新 yt-dlp 引擎')}
        </button>
        <button type="button" disabled={busy || cookieBusy} onClick={onClose}>{t('取消')}</button>
        <button type="submit" className="primary" disabled={busy || cookieBusy || !url.trim()}>
          {busy ? t('正在下载媒体…') : t('导入')}
        </button>
      </div>
    </form>
  </div>;
}
