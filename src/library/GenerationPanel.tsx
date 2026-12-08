import { useId, useRef, type ReactNode } from 'react';
import { useT } from '../i18n/locale';
import { GenerationModes, GenerationPanelControls } from './GenerationPanelControls';
import { GenerationCreditBar } from './GenerationCreditBar';
import { useGenerationBalance } from './useGenerationBalance';
import { GenerationEnhanceBar } from './GenerationEnhanceBar';
import { GenerationCreditStyles } from './GenerationCreditStyles';
import { allowedMode } from './generationPanelModel';
import { useGenerationPanel, type GenerationPanelOptions, type GenerationPanelController } from './useGenerationPanel';

export interface GenerationPanelProps extends GenerationPanelOptions {
  renderCreditControls?: (panel: GenerationPanelController) => ReactNode;
  renderEnhanceControls?: (panel: GenerationPanelController) => ReactNode;
}

export function GenerationStatus({ panel }: { panel: GenerationPanelController }) {
  const t = useT();
  const { cap, loading, job } = panel;
  const check = job.state === 'outcomeUnknown' || job.state === 'downloadRecoverable';
  const unavailable = !cap.ready || !allowedMode(panel.draft.mode, cap);
  const connectivity = job.state === 'idle' || job.state === 'completed';
  const messages = {
    idle: '', submitting: t('正在提交…'), queued: t('已排队，等待生成。'),
    running: job.progress === undefined ? t('正在生成…') : t('正在生成：{n}%', { n: job.progress }),
    completed: t('生成完成。'),
    failedBeforeSubmit: job.detail === 'gflow.validation.strictZeroSpend'
      ? t('零支出模式已阻止提交。请检查 gflow 设置。')
      : job.detail === 'gflow.error.creditCapExceeded' || job.detail === 'gflow.error.insufficientCredits'
        ? t('额度不足或已超过上限。请检查余额和上限后再确认。')
        : t('未提交。请检查提示词、素材和额度上限后再确认。'),
    downloadRecoverable: t('已有生成记录。请检查原任务并恢复下载，不要重新生成。'),
    outcomeUnknown: t('无法确认提交结果，可能已扣费。请检查原任务和 Flow 历史记录，不要重新提交。'),
  };
  const msg = connectivity && loading ? t('正在检查 gflow…')
    : connectivity && unavailable ? t('gflow 不可用。请在设置中检查安装、登录状态和可用模型，然后重新检查。')
      : messages[job.state];
  if (!msg) return null;
  const state = connectivity && !loading && unavailable ? 'unavailable' : job.state;
  return <div role="status" className="cc-gen-status" data-state={state}>
    <span>{msg}</span>
    {state === 'unavailable' && <button type="button" onClick={panel.refresh}>{t('重新检查')}</button>}
    {check && <button type="button" disabled={panel.checking}
      onClick={() => { void panel.checkProgress(); }}>{t('检查进度')}</button>}
  </div>;
}

export function GenerationPanel(props: GenerationPanelProps) {
  const panel = useGenerationPanel(props);
  return <GenerationPanelView panel={panel} renderCreditControls={props.renderCreditControls}
    renderEnhanceControls={props.renderEnhanceControls} />;
}

export function GenerationPanelView({ panel, renderCreditControls, renderEnhanceControls }: {
  panel: GenerationPanelController;
} & Pick<GenerationPanelProps, 'renderCreditControls' | 'renderEnhanceControls'>) {
  const t = useT();
  const id = useId();
  const prompt = useRef<HTMLTextAreaElement>(null);
  const credits = useGenerationBalance(panel.cap.status, panel.cap.ready ? undefined : panel.refresh);
  const { draft: d, edit } = panel;
  const image = d.mode === 'broll';
  // An old balance may still be displayed after a failed refresh, never used
  // for consent. The server independently rechecks the balance before dispatch.
  const balanceReady = !!credits.current && (image || credits.current.balance > 0);
  const guarded = { ...panel, canApprove: panel.canApprove && balanceReady,
    canSubmit: panel.canSubmit && balanceReady, submit: async () => { if (balanceReady) await panel.submit(); } };
  return <section className="cc-generation-panel" aria-label={t('AI 生成')}
    onKeyDown={event => {
      if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
      // Keep Tab local to the form instead of invoking the editor's ask-AI shortcut.
      event.stopPropagation();
      if (!event.shiftKey && event.target instanceof HTMLElement && event.target.matches('[role="tab"]')) {
        event.preventDefault();
        prompt.current?.focus();
      }
    }}>
    <GenerationCreditStyles />
    <GenerationModes panel={panel} controlsId={id} />
    <div id={id} role="tabpanel" aria-labelledby={`${id}-${d.mode}`} className="cc-gen-body">
      <GenerationStatus panel={panel} />
      <label className="cc-gen-field">{t('提示词')}
        <textarea ref={prompt} rows={3} placeholder={t('描述画面中的主体、动作和环境')}
          value={d.prompt} disabled={panel.locked} onChange={e => edit({ prompt: e.target.value })} />
      </label>
      {renderEnhanceControls ? renderEnhanceControls(guarded) :
        <GenerationEnhanceBar key={`${d.revision}:${panel.locked}`} draft={d} edit={edit} locked={panel.locked} />}
      <GenerationPanelControls panel={panel} />
      {renderCreditControls ? renderCreditControls(guarded) : <GenerationCreditBar panel={guarded} credits={credits} />}
      <button className="cc-gen-submit" type="button" disabled={!guarded.canSubmit}
        onClick={() => { void guarded.submit(); }}>{image ? t('生成图片') : t('生成视频')}</button>
    </div>
  </section>;
}
