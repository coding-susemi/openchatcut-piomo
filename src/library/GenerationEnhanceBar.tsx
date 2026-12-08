import { useEffect, useRef, useState } from 'react';
import { useGenerationCreditCopy } from './generationCreditCopy';
import { panelPost } from './generationPanelJob';
import type { GenerationPanelController } from './useGenerationPanel';

type LabelKey = 'visual' | 'framing' | 'camera' | 'lighting' | 'motion' | 'style';
type ReasonKey = 'not_configured' | 'unavailable' | 'invalid_output';
type Preview = { state: 'preview'; sections: [LabelKey, string][]; prompt: string };
type Enhancement = Preview | { state: 'idle' | 'loading' } | { state: 'unchanged'; reason: ReasonKey };
const invalid: Enhancement = { state: 'unchanged', reason: 'invalid_output' };

function readEnhancement(raw: unknown, revision: number, still: boolean): Enhancement {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid;
  const data = raw as Record<string, unknown>;
  if (data.draftRevision !== revision) return { state: 'idle' };
  if (data.status === 'unchanged') {
    const reason = data.reason;
    return reason === 'not_configured' || reason === 'unavailable' || reason === 'invalid_output'
      ? { state: 'unchanged', reason } : invalid;
  }
  if (data.status !== 'enhanced' || typeof data.prompt !== 'string' || !data.prompt.trim()
    || !data.sections || typeof data.sections !== 'object' || Array.isArray(data.sections)) return invalid;
  const fields = data.sections as Record<string, unknown>;
  const keys: LabelKey[] = still ? ['visual', 'framing', 'lighting', 'style']
    : ['visual', 'camera', 'lighting', 'motion', 'style'];
  const sections: Preview['sections'] = [];
  for (const key of keys) {
    const value = fields[key];
    if (typeof value !== 'string' || !value.trim()) return invalid;
    sections.push([key, value]);
  }
  return { state: 'preview', sections, prompt: data.prompt };
}

// The panel keys this component by draft revision. Editing, switching mode, or
// locking the generation unmounts its preview and aborts its pending response.
export function GenerationEnhanceBar({ draft, locked, edit }: Pick<GenerationPanelController, 'draft' | 'locked' | 'edit'>) {
  const t = useGenerationCreditCopy();
  const labels: Record<LabelKey, string> = { visual: t('画面内容'), framing: t('画面构图'),
    camera: t('镜头设计'), lighting: t('画面光照'), motion: t('画面运动'), style: t('画面风格') };
  const reasons: Record<ReasonKey, string> = { not_configured: t('未配置润色模型。可以继续使用原提示词。'),
    unavailable: t('润色暂不可用。可以继续使用原提示词。'), invalid_output: t('未收到有效的预览。可以继续使用原提示词。') };
  const [result, setResult] = useState<Enhancement>({ state: 'idle' });
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const enhance = async () => {
    if (locked || !draft.prompt.trim() || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setResult({ state: 'loading' });
    const still = draft.mode === 'broll';
    try {
      const r = await panelPost('/generate/gflow/enhance', {
        prompt: draft.prompt, draftRevision: draft.revision, framingOnly: still,
      }, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
      if (!controller.signal.aborted) setResult(r.status === 200 ? readEnhancement(r.data, draft.revision, still)
        : { state: 'unchanged', reason: 'unavailable' });
    } catch {
      if (!controller.signal.aborted) setResult({ state: 'unchanged', reason: 'unavailable' });
    } finally { active.current = null; }
  };
  const composed = result.state === 'preview' ? result.sections.map(([, s]) => /[.!?]$/.test(s) ? s : `${s}.`).join(' ') : '';
  return <div className="cc-gen-enhance">
    <button type="button" data-enhance="request" disabled={locked || !draft.prompt.trim() || result.state === 'loading'}
      onClick={() => { void enhance(); }}>{t('润色提示词')}</button>
    {result.state === 'loading' && <span role="status">{t('正在润色提示词…')}</span>}
    {result.state === 'unchanged' && <span role="status">{reasons[result.reason]}</span>}
    {result.state === 'preview' && <section className="cc-gen-preview" aria-label={t('润色预览')}>
      <strong>{t('润色预览')}</strong>
      <dl>{result.sections.map(([key, value]) => <div key={key}>
        <dt>{labels[key]}</dt><dd>{value}</dd>
      </div>)}</dl>
      {result.prompt !== composed && <div>{t('将应用的提示词')}<p>{result.prompt}</p></div>}
      <div className="cc-gen-preview-actions">
        <button type="button" data-enhance="apply" disabled={locked}
          onClick={() => edit({ prompt: result.prompt })}>{t('应用')}</button>
        <button type="button" data-enhance="keep" onClick={() => setResult({ state: 'idle' })}>{t('保留原文')}</button>
      </div>
    </section>}
  </div>;
}
