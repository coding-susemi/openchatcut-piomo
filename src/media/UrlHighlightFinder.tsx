import { useState } from 'react';
import type { MediaAsset } from '../editor/types';
import { useT } from '../i18n/locale';
import {
  formatHighlightTime, HIGHLIGHT_PAD_PRESETS,
  type HighlightPadPreset, type VideoHighlightCandidate,
} from '../../shared/yt-highlights';
import type { YtDlpCookieMode } from '../../shared/yt-dlp';
import { fetchVideoHighlights, importHighlightSection } from './urlHighlights';

interface UrlHighlightFinderProps {
  readonly url: string;
  readonly fps: number;
  readonly cookieMode: YtDlpCookieMode;
  readonly onImported: (asset: MediaAsset) => void;
  readonly onFillRange: (startTime: string, endTime: string) => void;
}

const DEFAULT_PRESET_ID = 'default';

function presetById(id: string): HighlightPadPreset {
  return HIGHLIGHT_PAD_PRESETS.find((preset) => preset.id === id)
    ?? HIGHLIGHT_PAD_PRESETS.find((preset) => preset.id === DEFAULT_PRESET_ID)!;
}

export function UrlHighlightFinder({
  url, fps, cookieMode, onImported, onFillRange,
}: UrlHighlightFinderProps) {
  const t = useT();
  const [presetId, setPresetId] = useState(DEFAULT_PRESET_ID);
  const [finding, setFinding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [candidates, setCandidates] = useState<VideoHighlightCandidate[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const find = async () => {
    const value = url.trim();
    if (!value || finding || importing) return;
    setFinding(true);
    setError(null);
    setNote(null);
    setCandidates(null);
    setSelected(new Set());
    try {
      const result = await fetchVideoHighlights({
        url: value,
        cookieMode,
        preset: presetById(presetId),
        maxResults: 8,
      });
      const found = result.candidates ?? [];
      setTitle(result.title ?? '');
      setDurationSeconds(result.durationSeconds ?? 0);
      setCandidates(found);
      if (!found.length) setError(t('没有找到高光候选。'));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setFinding(false);
    }
  };

  const importOne = async (candidate: VideoHighlightCandidate) => {
    if (importing || finding) return;
    setImporting(true);
    setProgress({ done: 0, total: 1 });
    setError(null);
    setNote(null);
    try {
      const asset = await importHighlightSection({ url, candidate, fps, cookieMode });
      onImported(asset);
      setNote(t('已导入 {n} 个片段到素材池', { n: 1 }));
      setSelected((current) => {
        const next = new Set(current);
        next.delete(candidate.id);
        return next;
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setImporting(false);
      setProgress(null);
    }
  };

  const importSelected = async () => {
    const picks = (candidates ?? []).filter((candidate) => selected.has(candidate.id));
    if (!picks.length || importing || finding) return;
    setImporting(true);
    setError(null);
    setNote(null);
    let imported = 0;
    try {
      for (const candidate of picks) {
        setProgress({ done: imported, total: picks.length });
        const asset = await importHighlightSection({ url, candidate, fps, cookieMode });
        onImported(asset);
        imported += 1;
        setProgress({ done: imported, total: picks.length });
        setSelected((current) => {
          const next = new Set(current);
          next.delete(candidate.id);
          return next;
        });
      }
      setNote(t('已导入 {n} 个片段到素材池', { n: imported }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      if (imported > 0) setNote(t('已导入 {n} 个片段到素材池', { n: imported }));
    } finally {
      setImporting(false);
      setProgress(null);
    }
  };

  return <section className="cc-url-import-highlights" aria-label={t('自动查找高光')}>
    <div className="cc-url-import-highlights-head">
      <strong>{t('自动查找高光')}</strong>
      <select
        value={presetId}
        aria-label={t('前后留白')}
        disabled={finding || importing}
        onChange={(event) => setPresetId(event.target.value)}
      >
        {HIGHLIGHT_PAD_PRESETS.map((preset) => (
          <option key={preset.id} value={preset.id}>{t(preset.label)}</option>
        ))}
      </select>
      <button
        type="button"
        disabled={!url.trim() || finding || importing}
        onClick={() => void find()}
      >
        {finding ? t('正在扫描聊天和字幕…') : t('查找高光')}
      </button>
    </div>
    <span className="cc-url-import-hint">{t('只读取热力图、聊天回放和字幕，不下载完整视频。')}</span>
    {error && <div className="cc-media-error" role="alert">{error}</div>}
    {note && <div className="cc-url-import-hint" role="status">{note}</div>}
    {candidates && candidates.length > 0 && <>
      <div className="cc-url-import-highlights-meta">
        <span>
          {title}
          {durationSeconds > 0 ? ` · ${formatHighlightTime(durationSeconds)}` : ''}
        </span>
        <span>{t('已选 {n} 个', { n: selected.size })}</span>
        <button
          type="button"
          disabled={!selected.size || importing || finding}
          onClick={() => void importSelected()}
        >
          {progress && importing
            ? t('导入中…（{n}/{total}）', { n: progress.done, total: progress.total })
            : t('导入所选（{n}）', { n: selected.size })}
        </button>
      </div>
      <ul className="cc-url-import-highlights-list">
        {candidates.map((candidate) => <li key={candidate.id}>
          <label className="cc-url-import-highlights-pick">
            <input
              type="checkbox"
              checked={selected.has(candidate.id)}
              disabled={importing || finding}
              onChange={() => toggle(candidate.id)}
            />
            <span className="cc-url-import-highlights-time">
              {candidate.startTime} ~ {candidate.endTime}
            </span>
          </label>
          <div className="cc-url-import-highlights-badges">
            {candidate.signals.includes('heatmap') && <span>{t('热力图')}</span>}
            {candidate.signals.includes('live_chat') && (
              <span>{t('聊天 {n} 条', { n: candidate.chatCount })}</span>
            )}
            {candidate.signals.includes('captions') && <span>{t('字幕')}</span>}
          </div>
          {candidate.quote && (
            <span className="cc-url-import-highlights-quote">&ldquo;{candidate.quote}&rdquo;</span>
          )}
          {candidate.sampleComments.length > 0 && (
            <span className="cc-url-import-highlights-chat">
              {candidate.sampleComments.slice(0, 2).join(' · ')}
            </span>
          )}
          <div className="cc-url-import-highlights-actions">
            <button
              type="button"
              disabled={importing || finding}
              onClick={() => onFillRange(candidate.startTime, candidate.endTime)}
            >
              {t('填入时间')}
            </button>
            <button
              type="button"
              disabled={importing || finding}
              onClick={() => void importOne(candidate)}
            >
              {t('导入此段')}
            </button>
          </div>
        </li>)}
      </ul>
    </>}
  </section>;
}
