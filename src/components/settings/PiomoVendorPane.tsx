import { useState, type ReactNode } from 'react';
import { theme } from '../../theme';
import { useT } from '../../i18n/locale';
import { VendorIcon } from './vendorIcons';
import { ModelCapabilityEditor } from './ModelCapabilityEditor';
import { modelValue, vendorConfigured, type SettingsField, type SettingsVendorPage } from './settingsSchema';
import { fieldCardBox, ON, pageNote, pane } from './settingsVendorPane.styles';
import type { FieldCtx } from './settingsVendorPane';
import { PiomoModelPicker } from '../piomo/PiomoModelPicker';

const PIOMO_MODEL_FIELD: SettingsField = {
  name: 'PIOMO_MODEL', label: 'PIOMO 模型', kind: 'text', defaultLabel: '',
};
const PIOMO_EFFORT_FIELD: SettingsField = {
  name: 'PIOMO_REASONING_EFFORT', label: '推理强度', kind: 'select',
  options: [{ value: '', label: '模型默认' }],
};

export function PiomoVendorPane({ page, hint, ctx, children, rawOverrides, onOverridesChange }: {
  page: SettingsVendorPage; hint: string; ctx: FieldCtx; children: ReactNode;
  rawOverrides: string; onOverridesChange: (value: string) => void;
}) {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  const status = ctx.piomo.status;
  const ready = Boolean(status?.installed && !status.error);
  const statusLabel = !status ? t('状态未知')
    : !status.installed ? t('CLI 未安装')
      : status.error ? t('连接异常') : t('CLI 已就绪');
  const on = vendorConfigured(
    ctx.status, page, ctx.codex.status, ctx.copilot.status, ctx.claudeCode.status, status,
  );
  const savedModel = (ctx.values.PIOMO_MODEL ?? modelValue(ctx.status, 'PIOMO_MODEL')).trim();
  const defaultModel = ctx.piomo.models.find((model) => model.isDefault)?.id ?? '';
  const selectedModel = savedModel || defaultModel;
  const capabilityModelId = selectedModel
    || ctx.piomo.models.find((model) => model.isDefault)?.id
    || '';
  const capabilityModel = ctx.piomo.models.find((model) => model.id === capabilityModelId);
  const effort = ctx.values.PIOMO_REASONING_EFFORT ?? modelValue(ctx.status, 'PIOMO_REASONING_EFFORT');
  return (
    <div style={pane}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <VendorIcon vendor={page.vendor} size={18} />
          <b style={{ fontSize: 13 }}>{t(page.title)}</b>
          <span style={{ fontSize: 11, color: on ? ON : theme.textDim }}>{statusLabel}</span>
        </div>
        <div style={{ fontSize: 11.5, color: theme.textDim, marginTop: 3, paddingLeft: 26 }}>
          {ready
            ? t('CLI 已就绪：请在下方选择订阅服务、模型与推理强度，或直接使用默认设置开始聊天。')
            : t(hint)}
        </div>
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
        {ctx.piomo.models.length > 0 && (
          <PiomoModelPicker
            models={ctx.piomo.models}
            value={selectedModel}
            effort={effort}
            onModelChange={(id) => ctx.onStage(PIOMO_MODEL_FIELD, id)}
            onEffortChange={(value) => ctx.onStage(PIOMO_EFFORT_FIELD, value)}
            showAll={showAll}
            onShowAllChange={setShowAll}
          />
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7, marginTop: page.note ? 9 : 0 }}>
          {children}
        </div>
        {capabilityModelId && (
          <ModelCapabilityEditor backend="piomo" provider="anthropic"
            modelId={capabilityModelId}
            rawOverrides={rawOverrides}
            piomoFacts={capabilityModel ? {
              contextWindowTokens: capabilityModel.contextWindowTokens,
              maxOutputTokens: capabilityModel.maxOutputTokens,
              supportsThinking: capabilityModel.supportsThinking,
              supportsImages: capabilityModel.supportsImages,
            } : undefined}
            onChange={onOverridesChange} />
        )}
      </section>
    </div>
  );
}
