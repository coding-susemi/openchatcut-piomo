import { useId } from 'react';
import { getLocale } from '../i18n/locale';
import { useGenerationCreditCopy } from './generationCreditCopy';
import { estimateCredits, type useGenerationBalance } from './useGenerationBalance';
import type { GenerationPanelController } from './useGenerationPanel';

export function GenerationCreditBar({ panel, credits }: {
  panel: GenerationPanelController; credits: ReturnType<typeof useGenerationBalance>;
}) {
  const t = useGenerationCreditCopy();
  const warningId = useId();
  const d = panel.draft;
  const e = estimateCredits(d);
  const capValid = Number.isSafeInteger(d.maxCredits) && d.maxCredits > 0;
  const { last, phase } = credits;
  const n = new Intl.NumberFormat(getLocale());
  const warning = !capValid ? t('请输入大于零的整数。') : d.maxCredits < e.high
    ? t('上限可能低于预计用量。Flow 可能会拒绝本次生成。') : '';
  return <div className="cc-gen-credit">
    <div className="cc-gen-credit-row">
      <div className="cc-gen-credit-reading" aria-live="polite">
        <span>{phase === 'error' && last ? t('上次确认的余额') : t('Flow 余额')}</span>
        <strong data-credit="balance">{last ? n.format(last.balance) : t('余额未知')}</strong>
        {last && (last.asOf ? <time dateTime={last.asOf}>{new Intl.DateTimeFormat(getLocale(), {
          dateStyle: 'short', timeStyle: 'short',
        }).format(new Date(last.asOf))}</time> : <small>{t('更新时间未知')}</small>)}
      </div>
      <button type="button" className="cc-gen-refresh" disabled={panel.loading || panel.locked || phase === 'loading'}
        onClick={() => { panel.approve(false); void credits.refresh(); }}>
        <span style={{ visibility: phase === 'error' ? 'hidden' : 'visible' }}>{t('刷新余额')}</span>
        <span style={{ visibility: phase === 'error' ? 'visible' : 'hidden' }}>{t('重新获取余额')}</span>
      </button>
    </div>
    {phase === 'loading' && <span role="status">{t('正在获取余额…')}</span>}
    {phase === 'error' && <span role="status">{t('未能刷新余额。请重试。')}</span>}
    <div className="cc-gen-credit-reading">
      <span>{t('预计用量')}</span>
      <strong data-credit="estimate">{e.kind === 'image' ? t('0 个 Flow 视频积分 · 每日图片配额另计')
        : e.kind === 'omni' ? `360p: ${n.format(e.low)} · 720p: ${n.format(e.high)}`
          : e.kind === 'veo-lp' ? t('符合条件的方案：低优先级预计 0 个积分')
          : t('约 {lo}–{hi} 个积分（取决于方案）', { lo: e.low, hi: e.high })}</strong>
    </div>
    {e.kind !== 'image' && <>
      <label className="cc-gen-cap">{t('每次使用上限（--max-credits）')}
        <input type="number" inputMode="numeric" min="1" step="1" data-credit="cap" disabled={panel.locked}
          value={Number.isFinite(d.maxCredits) ? d.maxCredits : ''} aria-invalid={!capValid}
          aria-describedby={warning ? warningId : undefined}
          onChange={event => panel.edit({ maxCredits: event.currentTarget.valueAsNumber })} />
      </label>
      {warning && <span role="status" id={warningId}>{warning}</span>}
      {credits.current?.balance === 0 && <span role="status">{t('余额为零，无法确认视频生成。')}</span>}
      <label className="cc-gen-approval">
        <input type="checkbox" checked={d.approved && panel.canApprove} disabled={!panel.canApprove}
          onChange={event => panel.approve(event.target.checked)} />
        {t('允许本次最多使用 {n} 个 Flow 视频积分', { n: capValid ? n.format(d.maxCredits) : '—' })}
      </label>
    </>}
  </div>;
}
