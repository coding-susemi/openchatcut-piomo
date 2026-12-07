import { useState } from 'react';
import {
  PIOMO_REASONING_EFFORTS,
  piomoModelsForProvider,
  piomoProviderLabel,
  piomoVisibleProviders,
  type PiomoAgentModel,
} from '../../../shared/piomo-agent';
import { useT } from '../../i18n/locale';
import { theme } from '../../theme';

export interface PiomoModelPickerProps {
  readonly models: readonly PiomoAgentModel[];
  readonly value: string;
  readonly effort: string;
  readonly onModelChange: (id: string) => void;
  readonly onEffortChange: (value: string) => void;
  readonly showAll: boolean;
  readonly onShowAllChange: (value: boolean) => void;
  readonly allowInherit?: boolean;
  readonly inheritLabel?: string;
}

function formatTokens(tokens: number | null): string {
  if (tokens === null || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions < 10 ? millions.toFixed(1).replace(/\.0$/, '') : Math.round(millions)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

const selectStyle: React.CSSProperties = {
  minWidth: 0,
  width: '100%',
  font: 'inherit',
  fontSize: 11.5,
  background: theme.panel,
  color: theme.text,
  border: `1px solid ${theme.border}`,
  borderRadius: 5,
  padding: '5px 6px',
};
const fieldStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 3 };
const labelStyle: React.CSSProperties = { fontSize: 10.5, color: theme.textDim };

export function PiomoModelPicker({
  models, value, effort, onModelChange, onEffortChange,
  showAll, onShowAllChange, allowInherit = false, inheritLabel,
}: PiomoModelPickerProps) {
  const t = useT();
  const [search, setSearch] = useState({ provider: '', text: '' });
  const selectedModel = models.find((model) => model.id === value);
  const providers = piomoVisibleProviders(models, showAll, selectedModel?.provider);
  const activeProvider = selectedModel && providers.includes(selectedModel.provider)
    ? selectedModel.provider
    : providers[0] ?? '';
  const providerModels = piomoModelsForProvider(models, activeProvider);
  const query = search.provider === activeProvider ? search.text : '';
  const filteredModels = query.trim()
    ? providerModels.filter((model) => model.model.toLowerCase().includes(query.trim().toLowerCase()))
    : providerModels;
  const providerAuthenticated = providerModels.some((model) => model.authenticated);
  const activeModel = selectedModel ?? providerModels[0];

  const chooseProvider = (provider: string): void => {
    const first = piomoModelsForProvider(models, provider)[0];
    if (first) onModelChange(first.id);
  };

  const supportsThinking = activeModel?.supportsThinking !== false;
  const inheritName = inheritLabel || t('模型默认');
  const effortValue = effort === '' || effort === 'default'
    ? (allowInherit && effort !== 'default' ? '' : 'default')
    : effort;
  const contextLabel = formatTokens(activeModel?.contextWindowTokens ?? null);
  const outputLabel = formatTokens(activeModel?.maxOutputTokens ?? null);
  const metadata = [
    contextLabel ? t('上下文 {value}', { value: contextLabel }) : '',
    outputLabel ? t('最大输出 {value}', { value: outputLabel }) : '',
    activeModel?.supportsThinking ? t('思考') : '',
    activeModel?.supportsImages ? t('图片') : '',
  ].filter(Boolean);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
      <label style={fieldStyle}>
        <span style={labelStyle}>{t('订阅服务 / 提供商')}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <select
            value={activeProvider}
            onChange={(event) => chooseProvider(event.target.value)}
            style={selectStyle}
            aria-label={t('订阅服务 / 提供商')}
          >
            {providers.map((provider) => (
              <option key={provider} value={provider}>
                {piomoProviderLabel(provider)}
                {models.some((model) => model.provider === provider && model.authenticated)
                  ? ' · ' + t('已登录') : ''}
              </option>
            ))}
          </select>
          <span style={{
            flex: '0 0 auto', fontSize: 10, color: theme.success,
            whiteSpace: 'nowrap',
          }}>
            {providerAuthenticated ? t('已登录') : ''}
          </span>
        </div>
      </label>
      <label style={fieldStyle}>
        <span style={labelStyle}>{t('模型')}</span>
        {providerModels.length > 30 && (
          <input
            type="search"
            value={query}
            onChange={(event) => setSearch({ provider: activeProvider, text: event.target.value })}
            placeholder={t('搜索模型')}
            aria-label={t('搜索模型')}
            style={{ ...selectStyle, marginBottom: 3 }}
          />
        )}
        <select
          value={filteredModels.some((model) => model.id === value) ? value : ''}
          onChange={(event) => { if (event.target.value) onModelChange(event.target.value); }}
          style={selectStyle}
          aria-label={t('模型')}
        >
          {!filteredModels.some((model) => model.id === value) && (
            <option value="">{value || t('选择模型')}</option>
          )}
          {filteredModels.map((model) => (
            <option key={model.id} value={model.id}>
              {model.model}{model.isDefault ? ' · ' + t('默认') : ''}
            </option>
          ))}
        </select>
        {metadata.length > 0 && (
          <span style={{ fontSize: 10, color: theme.textDim }}>{metadata.join(' · ')}</span>
        )}
      </label>
      <label style={fieldStyle}>
        <span style={labelStyle}>{t('推理强度')}</span>
        <select
          value={effortValue}
          onChange={(event) => {
            const next = event.target.value;
            onEffortChange(next === 'default' && !allowInherit ? '' : next);
          }}
          style={selectStyle}
          aria-label={t('推理强度')}
        >
          {allowInherit && <option value="">{t('沿用设置（{name}）', { name: inheritName })}</option>}
          <option value="default">{t('模型默认')}</option>
          {supportsThinking && PIOMO_REASONING_EFFORTS.map((level) => (
            <option key={level} value={level}>{level}</option>
          ))}
        </select>
      </label>
      <label style={{
        display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, color: theme.textDim,
        cursor: 'pointer',
      }}>
        <input
          type="checkbox"
          checked={showAll}
          onChange={(event) => onShowAllChange(event.target.checked)}
          style={{ accentColor: theme.accent }}
        />
        {t('显示全部提供商')}
      </label>
    </div>
  );
}
