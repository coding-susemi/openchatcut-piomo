import { useSyncExternalStore } from 'react';
import { theme } from '../../theme';
import { getClipPreviewAttached, setClipPreviewAttached, subscribeClipPreview } from '../../media/previewMedia';
import { useT } from '../../i18n/locale';
import {
  getPreviewSourceMode,
  setPreviewSourceMode,
  subscribeQualityMode,
  type PreviewSourceMode,
} from '../../media/qualityPolicy';

const PREVIEW_SOURCE_CYCLE: readonly PreviewSourceMode[] = ['auto', 'original', 'proxy'];

export function PreviewSourceToggle({ clip }: { clip?: {id:string; src:string} }) {
  const t = useT();
  const globalMode = useSyncExternalStore(subscribeQualityMode, getPreviewSourceMode, getPreviewSourceMode);
  const attached = useSyncExternalStore(subscribeClipPreview, () => clip && getClipPreviewAttached(clip.id), () => undefined);
  const mode = !clip ? globalMode : attached === undefined ? 'auto' : attached ? 'proxy' : 'original';
  const label = mode === 'original' ? t('高清') : mode === 'proxy' ? t('流畅') : t('自动');
  const title = mode === 'original'
    ? t('高清：显示原始素材，画质最好，可能更吃性能')
    : mode === 'proxy'
      ? t('流畅：使用轻量副本，播放更流畅')
      : t('自动：跟随画质策略（画质优先=高清，均衡=流畅）');
  return (
    <button
      type="button"
      onClick={() => {
        const index = PREVIEW_SOURCE_CYCLE.indexOf(mode);
        const next = PREVIEW_SOURCE_CYCLE[(index + 1) % PREVIEW_SOURCE_CYCLE.length]!;
        if (clip) void setClipPreviewAttached(clip.id, next === 'auto' ? undefined : next === 'proxy', clip.src);
        else setPreviewSourceMode(next);
      }}
      title={title}
      aria-label={title}
      style={{
        fontSize: 11, lineHeight: 1, padding: '3px 8px', borderRadius: 5, cursor: 'pointer',
        border: `0.5px solid ${theme.border}`,
        background: mode === 'original' ? theme.panelAlt : 'transparent',
        color: mode === 'auto' ? theme.textDim : theme.text,
      }}
    >
      {clip ? t('片段') : t('预览画质')}: {label}
    </button>
  );
}
