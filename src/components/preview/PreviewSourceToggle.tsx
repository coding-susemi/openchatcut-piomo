import { useSyncExternalStore } from 'react';
import { theme } from '../../theme';
import { useT } from '../../i18n/locale';
import {
  getPreviewSourceMode,
  setPreviewSourceMode,
  subscribeQualityMode,
  type PreviewSourceMode,
} from '../../media/qualityPolicy';

const PREVIEW_SOURCE_CYCLE: readonly PreviewSourceMode[] = ['auto', 'original', 'proxy'];

export function PreviewSourceToggle() {
  const t = useT();
  const mode = useSyncExternalStore(subscribeQualityMode, getPreviewSourceMode, getPreviewSourceMode);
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
        setPreviewSourceMode(PREVIEW_SOURCE_CYCLE[(index + 1) % PREVIEW_SOURCE_CYCLE.length]!);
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
      {t('预览画质')}: {label}
    </button>
  );
}
