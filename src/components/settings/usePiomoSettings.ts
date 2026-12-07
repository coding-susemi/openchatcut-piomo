import {
  useCallback, useEffect, useRef, useState, type RefObject,
} from 'react';
import type { PiomoAgentModel, PiomoAgentStatus } from '../../../shared/piomo-agent';
import { fetchPiomoModels, fetchPiomoStatus } from '../../agent/piomo/client';
import { applyPiomoAgentStatus } from '../../agent/model-selection';
import { t } from '../../i18n/locale';

interface RemoteStatusState {
  readonly status: PiomoAgentStatus | null;
  readonly loading: boolean;
  readonly error: string | null;
}

interface RemoteStatusControl {
  readonly state: RemoteStatusState;
  readonly refresh: (silent?: boolean) => Promise<PiomoAgentStatus | null>;
}

export interface PiomoSettingsController {
  readonly status: PiomoAgentStatus | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly modelBusy: boolean;
  readonly modelError: string | null;
  readonly models: readonly PiomoAgentModel[];
  readonly refresh: () => Promise<PiomoAgentStatus | null>;
  readonly discoverModels: () => Promise<readonly PiomoAgentModel[]>;
}

function useMountedRef(): RefObject<boolean> {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

function usePiomoStatusControl(): RemoteStatusControl {
  const mounted = useMountedRef();
  const [state, setState] = useState<RemoteStatusState>({ status: null, loading: true, error: null });
  const refresh = useCallback(async (silent = false): Promise<PiomoAgentStatus | null> => {
    if (!silent) setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const status = await fetchPiomoStatus();
      if (mounted.current) setState({ status, loading: false, error: null });
      return status;
    } catch {
      if (mounted.current) {
        setState((current) => ({
          ...current, loading: false, error: t('无法连接 PIOMO 服务，请确认开发服务正在运行。'),
        }));
      }
      return null;
    }
  }, [mounted]);
  useEffect(() => { void refresh(); }, [refresh]);
  return { state, refresh };
}

function usePiomoModels(enabled: boolean) {
  const mounted = useMountedRef();
  const autoStarted = useRef(false);
  const requestGeneration = useRef(0);
  const [models, setModels] = useState<readonly PiomoAgentModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reset = useCallback((): void => {
    requestGeneration.current += 1;
    autoStarted.current = false;
    if (!mounted.current) return;
    setModels([]);
    setBusy(false);
    setError(null);
  }, [mounted]);
  const discoverModels = useCallback(async (): Promise<readonly PiomoAgentModel[]> => {
    const generation = ++requestGeneration.current;
    setBusy(true); setError(null);
    try {
      const response = await fetchPiomoModels();
      if (generation !== requestGeneration.current) return [];
      if (response.error) {
        if (mounted.current) setError(t('读取模型失败：{message}', { message: response.error }));
        return [];
      }
      if (mounted.current) setModels(response.models);
      return response.models;
    } catch {
      if (generation === requestGeneration.current && mounted.current) {
        setError(t('无法读取 PIOMO 模型，请稍后重试。'));
      }
      return [];
    } finally {
      if (generation === requestGeneration.current && mounted.current) setBusy(false);
    }
  }, [mounted]);
  useEffect(() => {
    if (!enabled) {
      reset();
      return;
    }
    if (autoStarted.current) return;
    autoStarted.current = true;
    void discoverModels();
  }, [enabled, discoverModels, reset]);
  return { models, busy, error, discoverModels, reset };
}

export function usePiomoSettings(savedModel?: string, savedReasoningEffort?: string): PiomoSettingsController {
  const remote = usePiomoStatusControl();
  const models = usePiomoModels(remote.state.status?.installed === true);
  useEffect(() => {
    if (remote.state.status) {
      applyPiomoAgentStatus(remote.state.status, savedModel, models.models, savedReasoningEffort);
    }
  }, [models.models, remote.state.status, savedModel, savedReasoningEffort]);
  return {
    status: remote.state.status,
    loading: remote.state.loading,
    error: remote.state.error,
    modelBusy: models.busy,
    modelError: models.error,
    models: models.models,
    refresh: remote.refresh,
    discoverModels: models.discoverModels,
  };
}
