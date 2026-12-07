import { useState, type FormEvent } from 'react';
import type { MediaAsset } from '../editor/types';
import { useT } from '../i18n/locale';
import { importMediaFromUrl } from './urlImport';

interface UrlImportDialogProps {
  fps: number;
  onClose: () => void;
  onImported: (asset: MediaAsset) => void;
}

export function UrlImportDialog({ fps, onClose, onImported }: UrlImportDialogProps) {
  const t = useT();
  const [url, setUrl] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [busy, setBusy] = useState(false);
  const [engineBusy, setEngineBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [engineNote, setEngineNote] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = url.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    setEngineNote(null);
    try {
      const asset = await importMediaFromUrl({
        url: value,
        startTime: startTime.trim() || undefined,
        endTime: endTime.trim() || undefined,
        fps,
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
      if (event.key === 'Escape' && !busy && !engineBusy) {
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
      {error && <div className="cc-media-error" role="alert">{error}</div>}
      {engineNote && <div className="cc-url-import-hint" role="status">{engineNote}</div>}
      <div className="cc-url-import-actions">
        <button
          type="button"
          className="cc-url-import-engine"
          disabled={busy || engineBusy}
          onClick={() => void updateEngine()}
        >
          {engineBusy ? t('正在更新 yt-dlp…') : t('更新 yt-dlp 引擎')}
        </button>
        <button type="button" disabled={busy} onClick={onClose}>{t('取消')}</button>
        <button type="submit" className="primary" disabled={busy || !url.trim()}>
          {busy ? t('正在下载媒体…') : t('导入')}
        </button>
      </div>
    </form>
  </div>;
}
