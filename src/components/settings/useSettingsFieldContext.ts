import { useEffect, useState } from 'react';
import { useCodexSettings } from './useCodexSettings';
import { useCopilotSettings } from './useCopilotSettings';
import { useClaudeCodeSettings } from './useClaudeCodeSettings';
import { usePiomoSettings } from './usePiomoSettings';
import {
  isGflowReady, resolveGflowRouteSelection, useGflowSettings, withoutUnreadyGflowRoutes,
} from './settingsGflowVendor';
import { stageFieldValue } from './codexReasoning';
import { modelValue, omitKey, type KeyStatusResponse, type SettingsField, type StagedValues as Values } from './settingsSchema';
import type { FieldCtx } from './settingsFieldContext';

/** Builds the shared render context for every settings field (status + staged values + backend controllers). */
export function useSettingsFieldContext(
  status: KeyStatusResponse | null,
  values: Values,
  setValues: React.Dispatch<React.SetStateAction<Values>>,
  reveal: boolean,
  refreshStatus: () => Promise<void>,
  copilotEnabled: boolean,
  openPage: (route: string) => void,
): FieldCtx {
  const [modelOptions, setModelOptions] = useState<Record<string, readonly string[]>>({});
  const [autoClearedEffort, setAutoClearedEffort] = useState<string | null>(null);
  const codex = useCodexSettings(
    modelValue(status, 'CODEX_MODEL'),
    modelValue(status, 'CODEX_REASONING_EFFORT'),
  );
  const copilot = useCopilotSettings(copilotEnabled);
  const claudeCode = useClaudeCodeSettings(modelValue(status, 'CLAUDE_CODE_MODEL'));
  const piomo = usePiomoSettings(
    modelValue(status, 'PIOMO_MODEL'),
    modelValue(status, 'PIOMO_REASONING_EFFORT'),
  );
  const gflow = useGflowSettings();
  const onStage = (field: SettingsField, raw: string): void => {
    const requested = resolveGflowRouteSelection(field.name, raw, gflow.status);
    if (requested === null) return; // not-ready gflow is not stageable
    const staged = stageFieldValue(values, field, requested, status, codex.models, autoClearedEffort);
    setValues(staged.values);
    setAutoClearedEffort(staged.autoClearedEffort);
  };
  // A status refresh may turn a previously staged gflow choice invalid; drop it
  // so the Save button cannot persist a selection the route no longer allows.
  useEffect(() => {
    if (isGflowReady(gflow.status)) return;
    setValues((previous) => withoutUnreadyGflowRoutes(previous, gflow.status));
  }, [gflow.status, setValues]);
  useEffect(() => {
    if (!('CODEX_MODEL' in values) && !('CODEX_REASONING_EFFORT' in values)) {
      setAutoClearedEffort(null);
    }
  }, [values]);
  const onToggleClear = (field: SettingsField): void => {
    if (field.name === 'CODEX_MODEL' || field.name === 'CLAUDE_CODE_MODEL' || field.name === 'PIOMO_MODEL') {
      onStage(field, values[field.name] === '' ? modelValue(status, field.name) : '');
      return;
    }
    setValues((previous) => previous[field.name] === ''
      ? omitKey(previous, field.name)
      : { ...previous, [field.name]: '' });
  };
  return {
    status, values, reveal, onStage, onToggleClear, modelOptions, codex, copilot, claudeCode, piomo, gflow,
    refreshStatus, openPage,
    onModelsDiscovered: (name, models) => {
      setModelOptions((previous) => ({ ...previous, [name]: [...new Set(models)] }));
    },
  };
}
