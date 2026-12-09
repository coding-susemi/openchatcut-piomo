import { useEffect, useState } from 'react';
import { useT } from '../../i18n/locale';
import { promoteAgentBackendProbes } from '../../app/appShell';
import { theme } from '../../theme';
import {
  reasoningOverrideFor, selectAgentModel, type AgentModelChoice, type ReasoningOverride,
} from '../../agent/model-selection';
import { isRetiredModel, retirementFor } from '../../../shared/model-retirements';
import { isPiomoSubscriptionProvider, type PiomoAgentModel } from '../../../shared/piomo-agent';
import { Icon } from '../icons';
import { PiomoModelPicker } from '../piomo/PiomoModelPicker';
import { ComposerPopover } from './ComposerPopover';
import type { ComposerModelView } from './useComposerModelView';
import codexPng from '../../../assets/vendor-icons/codex-color.png';
import copilotSvg from '../../../assets/vendor-icons/copilot.svg?raw';
import claudeSvg from '../../../assets/vendor-icons/claude-color.svg';

function ChoiceRetirement({ model }: { readonly model: string }) {
  const t = useT();
  const retirement = retirementFor(model);
  if (!retirement) return null;
  return (
    <small style={{ display: 'block', color: theme.danger, fontSize: 10, lineHeight: 1.4 }}>
      {isRetiredModel(model)
        ? t('该模型已于 {date} 停用', { date: retirement.retiredAt })
        : t('该模型将于 {date} 停用', { date: retirement.retiredAt })}
    </small>
  );
}

function ChoiceLogo({ backend }: { backend: 'api' | 'codex' | 'copilot' | 'claude-code' | 'piomo' }) {
  if (backend === 'copilot') {
    return (
      <span
        aria-hidden
        dangerouslySetInnerHTML={{ __html: copilotSvg }}
        style={{ width: 18, height: 18, borderRadius: 5, flex: '0 0 auto', display: 'flex', alignItems: 'center', justifyContent: 'center', background: theme.panel, border: `0.5px solid ${theme.borderLight}`, color: theme.text, fontSize: 12 }}
      />
    );
  }
  if (backend !== 'codex' && backend !== 'claude-code') return null;
  return (
    <img
      src={backend === 'codex' ? codexPng : claudeSvg}
      alt=""
      aria-hidden
      style={{ width: 18, height: 18, borderRadius: 5, objectFit: 'contain', flex: '0 0 auto', background: theme.panel, border: `0.5px solid ${theme.borderLight}` }}
    />
  );
}

export function CodexReasoningPicker({ model, override, onChange }: {
  readonly model: AgentModelChoice | undefined;
  readonly override?: ReasoningOverride;
  readonly onChange: (value: ReasoningOverride | undefined) => void;
}) {
  const t = useT();
  if (model?.backend !== 'codex' || !model.codexReasoningEfforts?.length) return null;
  const effort = reasoningOverrideFor(model, override);
  return (
    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 8px', fontSize: 11.5, color: theme.text }}>
      <span>{t('推理强度')}</span>
      <select
        value={effort === undefined ? '' : effort === null ? 'default' : `effort:${effort}`}
        onChange={(event) => {
          const value = event.target.value;
          onChange(value ? { modelId: model.id, effort: value === 'default' ? null : value.slice('effort:'.length) } : undefined);
        }}
        style={{ minWidth: 0, maxWidth: '70%', background: theme.panel, color: theme.text, border: `1px solid ${theme.border}`, borderRadius: 4, padding: '3px 5px', font: 'inherit' }}
      >
        <option value="">{t('沿用设置（{name}）', { name: model.reasoningEffort || t('模型默认') })}</option>
        <option value="default">{t('模型默认')}</option>
        {model.codexReasoningEfforts.map((value) => <option key={value} value={`effort:${value}`}>{value}</option>)}
      </select>
    </label>
  );
}

function piomoModelsFromChoices(choices: readonly AgentModelChoice[]): PiomoAgentModel[] {
  return choices
    .filter((choice) => choice.backend === 'piomo')
    .map((choice) => {
      const provider = choice.piomoProvider ?? choice.model.split('/')[0] ?? 'piomo';
      const model = choice.model.startsWith(provider + '/')
        ? choice.model.slice(provider.length + 1)
        : choice.model;
      return {
        id: choice.model,
        label: choice.model,
        provider,
        model,
        contextWindowTokens: choice.capabilities.contextWindowTokens.value,
        maxOutputTokens: choice.capabilities.maxOutputTokens.value,
        supportsThinking: choice.capabilities.supportsReasoning.value,
        supportsImages: choice.capabilities.supportsImages.value,
        authenticated: choice.piomoAuthenticated === true,
        subscription: isPiomoSubscriptionProvider(provider),
        isDefault: false,
      };
    });
}

export function ComposerModelPicker({
  anchor, onClose, view, reasoningOverride, onReasoningOverrideChange,
}: {
  readonly anchor: HTMLElement | null;
  readonly onClose: () => void;
  readonly view: ComposerModelView;
  readonly reasoningOverride?: ReasoningOverride;
  readonly onReasoningOverrideChange: (value: ReasoningOverride | undefined) => void;
}) {
  const t = useT();
  useEffect(() => { promoteAgentBackendProbes(); }, []);
  const [piomoShowAll, setPiomoShowAll] = useState(false);
  const choices = view.modelState.choices.filter((choice) => (
    choice.id === view.modelState.activeId || !isRetiredModel(choice.model)
  ));
  const activeModel = view.activeModel;
  const piomoModels = piomoModelsFromChoices(choices);
  const activePiomo = activeModel?.backend === 'piomo' ? activeModel : undefined;
  const effectiveOverride = reasoningOverride?.modelId === activePiomo?.id
    ? reasoningOverride
    : undefined;
  const effortValue = effectiveOverride === undefined
    ? ''
    : effectiveOverride.effort === null ? 'default' : effectiveOverride.effort;
  return (
    <ComposerPopover width={activePiomo ? 300 : 278} anchor={anchor} onClose={onClose} role="dialog" ariaLabel={t('本条对话使用的模型')}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 10.5, color: theme.textDim, padding: '4px 8px 6px' }}>
        <span>{t('本条对话使用的模型')}</span>
        <span title={view.contextTitle} style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{view.contextLabel}</span>
      </div>
      {activePiomo ? (
        <>
          {piomoModels.length > 0 ? (
            <div style={{ padding: '0 8px 8px' }}>
              <PiomoModelPicker
                models={piomoModels}
                value={activePiomo.model}
                effort={effortValue}
                onModelChange={(id) => selectAgentModel(`piomo:${id}`)}
                onEffortChange={(value) => {
                  if (value === '') {
                    onReasoningOverrideChange(undefined);
                  } else if (value === 'default') {
                    onReasoningOverrideChange({ modelId: activePiomo.id, effort: null });
                  } else {
                    onReasoningOverrideChange({ modelId: activePiomo.id, effort: value });
                  }
                }}
                showAll={piomoShowAll}
                onShowAllChange={setPiomoShowAll}
                allowInherit
                inheritLabel={activePiomo.reasoningEffort || t('模型默认')}
              />
            </div>
          ) : (
            <div style={{ padding: '7px 9px 9px', color: theme.textDim, fontSize: 11.5, lineHeight: 1.5 }}>
              {view.modelState.loaded ? t('请先在设置中配置一个模型厂商。') : t('正在读取模型配置…')}
            </div>
          )}
        </>
      ) : (
        <>
          <CodexReasoningPicker
            model={activeModel}
            override={reasoningOverride}
            onChange={onReasoningOverrideChange}
          />
          {view.modelState.choices.length === 0 && (
            <div style={{ padding: '7px 9px 9px', color: theme.textDim, fontSize: 11.5, lineHeight: 1.5 }}>
              {view.modelState.loaded ? t('请先在设置中配置一个模型厂商。') : t('正在读取模型配置…')}
            </div>
          )}
          {choices.map((choice) => {
            const active = choice.id === view.modelState.activeId;
            return (
              <button type="button" key={choice.id}
                onClick={() => { selectAgentModel(choice.id); onClose(); }}
                style={{ display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: '7px 9px', border: 0, borderRadius: 3, background: active ? theme.panel : 'transparent', color: theme.text, cursor: 'pointer', textAlign: 'left' }}>
                <ChoiceLogo backend={choice.backend} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <strong style={{ display: 'block', fontSize: 11.5, fontWeight: 600 }}>{choice.providerLabel}</strong>
                  <small style={{ display: 'block', color: theme.textDim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{choice.model}</small>
                  <ChoiceRetirement model={choice.model} />
                </span>
                {active && <span style={{ color: theme.accent, lineHeight: 0 }}><Icon name="check" size={13} /></span>}
              </button>
            );
          })}
        </>
      )}
    </ComposerPopover>
  );
}
