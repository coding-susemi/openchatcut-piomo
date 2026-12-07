import type { ReactNode } from 'react';
import { theme } from '../../theme';
import { useT } from '../../i18n/locale';
import { VendorIcon } from './vendorIcons';
import { ModelCapabilityEditor } from './ModelCapabilityEditor';
import { modelValue, vendorConfigured, type SettingsVendorPage } from './settingsSchema';
import { fieldCardBox, ON, pageNote, pane } from './settingsVendorPane.styles';
import type { FieldCtx } from './settingsVendorPane';

/** PIOMO backend page: CLI status, model list and the capability override editor. */
export function PiomoVendorPane({ page, hint, ctx, children, rawOverrides, onOverridesChange }: {
  page: SettingsVendorPage; hint: string; ctx: FieldCtx; children: ReactNode;
  rawOverrides: string; onOverridesChange: (value: string) => void;
}) {
  const t = useT();
  const status = ctx.piomo.status;
  const statusLabel = !status ? t('状态未知')
    : !status.installed ? t('CLI 未安装')
      : status.error ? t('连接异常') : t('CLI 已就绪');
  const on = vendorConfigured(
    ctx.status, page, ctx.codex.status, ctx.copilot.status, ctx.claudeCode.status, status,
  );
  const capabilityModelId = (ctx.values.PIOMO_MODEL ?? modelValue(ctx.status, 'PIOMO_MODEL'))
    || ctx.piomo.models.find((model) => model.isDefault)?.id
    || '';
  return (
    <div style={pane}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <VendorIcon vendor={page.vendor} size={18} />
          <b style={{ fontSize: 13 }}>{t(page.title)}</b>
          <span style={{ fontSize: 11, color: on ? ON : theme.textDim }}>{statusLabel}</span>
        </div>
        <div style={{ fontSize: 11.5, color: theme.textDim, marginTop: 3, paddingLeft: 26 }}>{t(hint)}</div>
      </div>
      <section style={fieldCardBox}>
        {page.note && <div style={pageNote}>{t(page.note)}</div>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: theme.textDim }}>
          <span>{status?.path || t('未检测到 PIOMO CLI')}</span>
          <button
            type="button"
            onClick={() => { void ctx.piomo.refresh(); void ctx.piomo.discoverModels(); }}
            style={{
              font: 'inherit', fontSize: 11, color: theme.accent, background: 'none',
              border: 'none', padding: 0, cursor: 'pointer',
            }}
          >
            {ctx.piomo.modelBusy ? t('正在读取…') : t('重新检测并读取模型')}
          </button>
        </div>
        {ctx.piomo.error && <div style={{ fontSize: 11, color: theme.danger }}>{ctx.piomo.error}</div>}
        {ctx.piomo.modelError && <div style={{ fontSize: 11, color: theme.danger }}>{ctx.piomo.modelError}</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7, marginTop: page.note ? 9 : 0 }}>
          {children}
        </div>
        {capabilityModelId && (
          <ModelCapabilityEditor backend="piomo" provider="anthropic"
            modelId={capabilityModelId}
            rawOverrides={rawOverrides}
            onChange={onOverridesChange} />
        )}
      </section>
    </div>
  );
}
