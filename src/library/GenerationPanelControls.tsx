import { useId, useRef } from 'react';
import { useT } from '../i18n/locale';
import { modes, allowedMode, durationChoices, modelChoices, type GenerationMode } from './generationPanelModel';
import type { GenerationPanelController } from './useGenerationPanel';

type Props = { panel: GenerationPanelController };
export function GenerationModes({ panel, controlsId }: Props & { controlsId: string }) {
  const t = useT();
  const labels: Record<GenerationMode, string> = {
    text: t('文字转视频'), imageVideo: t('图片转视频'), frames: t('首尾帧'), broll: t('B 卷图片'),
  };
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return <div className="cc-gen-modes" role="tablist" aria-label={t('生成模式')}>
    {modes.map((mode, i) => {
      const selected = mode === panel.draft.mode;
      return <button key={mode} ref={el => { refs.current[i] = el; }} role="tab" type="button"
        id={`${controlsId}-${mode}`} aria-selected={selected} aria-controls={controlsId}
        disabled={!allowedMode(mode, panel.cap) || panel.locked} tabIndex={selected ? 0 : -1}
        onClick={() => { if (!selected) panel.edit({ mode }); }}
        onKeyDown={e => {
          const available = modes.filter(m => allowedMode(m, panel.cap));
          const index = available.indexOf(mode);
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? available.length - 1 :
            e.key === 'ArrowLeft' ? (index - 1 + available.length) % available.length :
            e.key === 'ArrowRight' ? (index + 1) % available.length : -1;
          if (next < 0) return;
          e.preventDefault();
          const target = available[next];
          panel.edit({ mode: target }); refs.current[modes.indexOf(target)]?.focus();
        }}>{labels[mode]}</button>;
    })}
  </div>;
}

function ImagePicker({ panel, field, label }: Props & { field: 'initial' | 'end' | 'reference'; label: string }) {
  const t = useT();
  const id = useId();
  return <div className="cc-gen-field"><label htmlFor={id}>{label}</label>
    <div className="cc-gen-picker">
      <select id={id} value={panel.draft[field]} disabled={!panel.images.length || panel.locked}
        onChange={e => panel.edit({ [field]: e.target.value })}>
        <option value="">{panel.images.length ? t('从素材池选择图片') : t('请先将图片导入素材池')}</option>
        {panel.images.map(img => <option key={img.id} value={img.id}>{img.name}</option>)}
      </select>
      <button type="button" disabled={panel.locked || !panel.draft[field]} aria-label={t('移除{frame}', { frame: label })}
        onClick={() => panel.edit({ [field]: '' })}>{t('移除')}</button>
    </div>
  </div>;
}

export function GenerationPanelControls({ panel }: Props) {
  const t = useT();
  const { draft: d, edit, cap } = panel;
  const image = d.mode === 'broll';
  const models = modelChoices(d.mode, cap);
  return <>
    <div className="cc-gen-options">
      <label className="cc-gen-field">{t('模型')}
        <select value={image ? d.imageModel : d.videoModel} disabled={panel.locked || !models.length}
          onChange={e => edit(image ? { imageModel: e.target.value } : { videoModel: e.target.value })}>
          {models.map(model => <option key={model}>{model}</option>)}
        </select>
      </label>
      <label className="cc-gen-field">{t('画面比例')}
        <select value={image ? d.imageRatio : d.videoRatio} disabled={panel.locked}
          onChange={e => edit(image ? { imageRatio: e.target.value } : { videoRatio: e.target.value })}>
          {(image ? cap.imageRatios : cap.videoRatios).map(r => <option key={r}>{r}</option>)}
        </select>
      </label>
      {!image && <label className="cc-gen-field">{t('时长')}
        <select value={d.duration} disabled={panel.locked}
          onChange={e => edit({ duration: Number(e.target.value) })}>
          {durationChoices(d, cap).map(s => <option key={s} value={s}>{t('{n} 秒', { n: s })}</option>)}
        </select>
      </label>}
    </div>
    {d.mode === 'imageVideo' && cap.videos.find(m => m.name === d.videoModel)?.supportsReference &&
      <label className="cc-gen-field">{t('图片用途')}
        <select value={d.imageRole} disabled={panel.locked}
          onChange={e => edit({ imageRole: e.target.value === 'reference' ? 'reference' : 'initial' })}>
          <option value="initial">{t('首帧')}</option><option value="reference">{t('参考图')}</option>
        </select>
      </label>}
    {d.mode === 'imageVideo' && d.imageRole === 'reference'
      ? <ImagePicker panel={panel} field="reference" label={t('参考图')} />
      : (d.mode === 'imageVideo' || d.mode === 'frames') && <ImagePicker panel={panel} field="initial" label={t('首帧')} />}
    {d.mode === 'frames' && <ImagePicker panel={panel} field="end" label={t('尾帧')} />}
  </>;
}
