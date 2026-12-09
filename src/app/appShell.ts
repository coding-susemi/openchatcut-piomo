import { startUiLocaleSync } from '../i18n/localeSync';
import { t } from '../i18n/locale';
import { markBootMilestone } from './bootMarks';
import { useCallback, useEffect, useState } from 'react';
import { applyGflowReady, applyLiveCaps, applyLiveKeyStatus, applyLiveModels, applyLocalTranscriptionReady, gflowReadyFromStatus } from '../agent/capabilities';
import { fetchCodexModels, fetchCodexStatus } from '../agent/codex/client';
import { fetchCopilotModels, fetchCopilotStatus } from '../agent/copilot/client';
import { fetchClaudeCodeModels, fetchClaudeCodeStatus } from '../agent/claude-code/client';
import { fetchPiomoStatus } from '../agent/piomo/client';
import { applyAgentModelStatus, applyClaudeCodeAgentStatus, applyCodexAgentStatus, applyCopilotAgentStatus, applyPiomoAgentStatus, selectAgentModel, getActiveAgentModelChoice, getAgentModelSnapshot } from '../agent/model-selection';
import { loadAgentModelPref } from '../persist/sessionPrefs';
import type { ProjectDoc, TimelineState } from '../editor/types';
import {
  createProject,
  docFromTimeline,
  hasProjectHistory,
  listProjects,
} from '../persist/projectStore';
import type { ProjectMeta } from '../persist/projectStoreCoordinators';
import { kvRemoteMode } from '../persist/sharedKv';
import { projectStoreWriteCredential } from '../persist/projectStoreTransport';

export type AppRoute = { name: 'dashboard' } | { name: 'editor'; id: string };

interface LiveAgentStatus {
  readonly caps?: Record<string, boolean>;
  readonly keys?: Record<string, { readonly configured: boolean }>;
  readonly models?: Record<string, string>;
}

const emptyState = (): TimelineState => ({
  fps: 30,
  width: 1920,
  height: 1080,
  items: [],
  selectedId: null,
  trackOrder: ['track_v1'],
  tracks: { track_v1: { kind: 'video' } },
});

export const emptyProjectDoc = (): ProjectDoc => docFromTimeline(emptyState());
// Keep the sample timeline out of established users' startup bundle; it is needed only on first run.
const seedDoc = async (): Promise<ProjectDoc> => docFromTimeline((await import('../editor/initial')).INITIAL);

function parseHash(): AppRoute {
  const match = window.location.hash.match(/^#\/editor\/(.+)$/);
  return match ? { name: 'editor', id: match[1] } : { name: 'dashboard' };
}

export function navigateTo(hash: string): void {
  window.location.hash = hash;
}

/**
 * Free local Whisper is invisible to the key store: a downloaded tier is what
 * makes transcription available without a provider or API key. Deliberate lazy
 * boundary — the ASR catalog client must not join the startup bundle.
 */
async function probeLocalTranscription(): Promise<boolean> {
  try {
    const { anyLocalAsrReady, fetchLocalAsrCatalog } = await import('../transcript/local-asr-readiness');
    const catalog = await fetchLocalAsrCatalog();
    return catalog !== null && anyLocalAsrReady(catalog);
  } catch {
    return false;
  }
}

async function syncCopilotBackend(
  isActive: () => boolean,
  savedModel?: string,
  savedReasoningEffort?: string,
): Promise<void> {
  try {
    const status = await fetchCopilotStatus();
    if (!isActive()) return;
    const models = status.installed && status.supported && status.authenticated
      ? await fetchCopilotModels().catch(() => null)
      : null;
    if (isActive()) applyCopilotAgentStatus(
      status, savedModel, savedReasoningEffort, models && !models.error ? models.models : [],
    );
    markBootMilestone('copilot-applied');
  } catch {
    // An optional backend must not prevent configured API/Codex models from loading.
  }
}

/**
 * Claude Code is a first-class CLI backend like Codex, so its status has to be
 * discovered on app launch rather than the first time Settings mounts: the
 * model picker builds its Anthropic entries from this status, and before this
 * ran at startup the backend stayed invisible until the user opened Settings
 * and re-detected the CLI by hand.
 */
async function syncClaudeCodeBackend(isActive: () => boolean, savedModel?: string): Promise<void> {
  try {
    const status = await fetchClaudeCodeStatus();
    if (!isActive()) return;
    const models = status.installed && status.account?.loggedIn === true
      ? await fetchClaudeCodeModels().catch(() => null)
      : null;
    if (isActive()) {
      applyClaudeCodeAgentStatus(status, savedModel, models && !models.error ? models.models : []);
      markBootMilestone('claude-code-applied');
    }
  } catch {
    // An optional backend must not prevent configured API/Codex models from loading.
  }
}

/**
 * PIOMO is detected independently of a saved model, so an installed CLI shows
 * up in the composer immediately. The full model list is only fetched from
 * Settings (it spawns the CLI), keeping app startup fast.
 */
async function syncPiomoBackend(isActive: () => boolean, savedModel?: string): Promise<void> {
  try {
    const status = await fetchPiomoStatus();
    if (isActive()) {
      applyPiomoAgentStatus(status, savedModel);
      markBootMilestone('piomo-applied');
    }
  } catch {
    // An optional backend must not prevent configured API/Codex models from loading.
  }
}

/**
 * gflow readiness is a verified server fact (installed + supported + live model
 * catalog + credits), not a saved key. It is probed detached so slow CLI reads
 * never delay app startup; any failure/malformed payload fails closed.
 */
async function syncGflowReadiness(isActive: () => boolean): Promise<void> {
  try {
    const response = await fetch('/api/gflow/status', {
      cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
    if (!isActive()) return;
    const status = response.ok ? await response.json().catch(() => null) : null;
    applyGflowReady(gflowReadyFromStatus(status));
    markBootMilestone('gflow-applied');
  } catch {
    if (isActive()) applyGflowReady(false);
  }
}

async function syncCodexBackend(
  isActive: () => boolean,
  savedModel?: string,
  savedReasoningEffort?: string,
): Promise<void> {
  try {
    const status = await fetchCodexStatus();
    if (!isActive()) return;
    const models = status.installed && status.account?.type !== 'apiKey'
      ? await fetchCodexModels().catch(() => null)
      : null;
    if (!isActive()) return;
    applyCodexAgentStatus(
      status,
      savedModel,
      savedReasoningEffort,
      models && !models.error ? models.models : [],
    );
    markBootMilestone('codex-applied');
    // A user-pinned model always wins; only an unpinned composer jumps to Codex.
    const active = getActiveAgentModelChoice();
    if (active && active.backend !== 'codex' && !loadAgentModelPref()) {
      const codex = getAgentModelSnapshot().choices.find((choice) => choice.backend === 'codex');
      if (codex) selectAgentModel(codex.id);
    }
  } catch {
    // An optional backend must not prevent configured API models from loading.
  }
}

async function syncLocalTranscription(isActive: () => boolean): Promise<void> {
  const ready = await probeLocalTranscription();
  if (!isActive()) return;
  // Applied after applyLiveCaps, so the local flag is never overwritten by the key snapshot.
  applyLocalTranscriptionReady(ready);
  markBootMilestone('local-asr-settled');
}

type OptionalBackendProbe = 'codex' | 'claude-code' | 'piomo' | 'local-asr' | 'gflow';

const PROBE_IDLE_TIMEOUT_MS = 2_000;

interface PendingProbe {
  cancel(): void;
  start(): void;
}

let pendingProbes = new Map<OptionalBackendProbe, PendingProbe>();

function runDetached(work: () => Promise<void>): void {
  void work().catch(() => {
    // Detached optional backends never surface as startup failures.
  });
}

function scheduleProbe(
  name: OptionalBackendProbe,
  work: () => Promise<void>,
  savedBackend: boolean,
): void {
  if (savedBackend) {
    runDetached(work);
    return;
  }
  const start = () => {
    pendingProbes.delete(name);
    runDetached(work);
  };
  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback(start, { timeout: PROBE_IDLE_TIMEOUT_MS });
    pendingProbes.set(name, { cancel: () => cancelIdleCallback(handle), start });
    return;
  }
  const handle = setTimeout(start, 0);
  pendingProbes.set(name, { cancel: () => clearTimeout(handle), start });
}

function resetPendingProbes(): void {
  for (const probe of pendingProbes.values()) probe.cancel();
  pendingProbes.clear();
}

/** Runs the still-idle optional probes now: opening the model picker, Settings, or the transcript panel. */
export function promoteAgentBackendProbes(names?: readonly OptionalBackendProbe[]): void {
  for (const [name, probe] of [...pendingProbes]) {
    if (names && !names.includes(name)) continue;
    probe.cancel();
    probe.start();
  }
}

async function fetchLiveAgentStatus(): Promise<LiveAgentStatus> {
  const response = await fetch('/api/keys');
  if (!response.ok) throw new Error('Agent key status is unavailable.');
  return response.json() as Promise<LiveAgentStatus>;
}

export async function syncAgentBackends(isActive: () => boolean): Promise<void> {
  resetPendingProbes();
  // The fast key snapshot lands on its own; optional CLI probes may take seconds and no longer hold it back.
  const keyStatus = await fetchLiveAgentStatus().catch(() => null);
  if (!isActive()) return;
  let savedCodexModel: string | undefined;
  let savedCodexReasoningEffort: string | undefined;
  let savedClaudeCodeModel: string | undefined;
  let savedPiomoModel: string | undefined;
  if (keyStatus) {
    const { caps, keys, models } = keyStatus;
    if (caps) applyLiveCaps(caps);
    if (keys) applyLiveKeyStatus(keys);
    if (models) {
      applyLiveModels(models);
      applyAgentModelStatus(keys ?? {}, models);
      savedCodexModel = models.CODEX_MODEL;
      savedCodexReasoningEffort = models.CODEX_REASONING_EFFORT;
      savedClaudeCodeModel = models.CLAUDE_CODE_MODEL;
      savedPiomoModel = models.PIOMO_MODEL;
      if (models.COPILOT_MODEL || loadAgentModelPref()?.startsWith('copilot:')) {
        runDetached(() => syncCopilotBackend(isActive, models.COPILOT_MODEL, models.COPILOT_REASONING_EFFORT));
      }
    }
    startUiLocaleSync(models?.UI_LOCALE);
    markBootMilestone('agent-keys-applied');
  }
  // Saved backends probe immediately; the rest wait for a bounded idle slot and are promoted on demand.
  scheduleProbe('codex', () => syncCodexBackend(isActive, savedCodexModel, savedCodexReasoningEffort),
    Boolean(savedCodexModel || savedCodexReasoningEffort));
  scheduleProbe('local-asr', () => syncLocalTranscription(isActive), false);
  scheduleProbe('claude-code', () => syncClaudeCodeBackend(isActive, savedClaudeCodeModel), Boolean(savedClaudeCodeModel));
  scheduleProbe('piomo', () => syncPiomoBackend(isActive, savedPiomoModel), Boolean(savedPiomoModel));
  scheduleProbe('gflow', () => syncGflowReadiness(isActive), false);
}

export function useAppRoute(): AppRoute {
  const [route, setRoute] = useState<AppRoute>(parseHash());
  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return route;
}

export function useAgentBackendSync(): void {
  useEffect(() => {
    let alive = true;
    void syncAgentBackends(() => alive);
    return () => { alive = false; };
  }, []);
}

export interface ProjectStartupSource {
  list(): Promise<ProjectMeta[]>;
  hasHistory(): Promise<boolean>;
  canSeedDemo(): boolean;
  createDemo(): Promise<ProjectMeta>;
}

const projectStartupSource: ProjectStartupSource = {
  list: listProjects,
  hasHistory: hasProjectHistory,
  canSeedDemo: () => kvRemoteMode() === 'local' || projectStoreWriteCredential(),
  createDemo: async () => createProject(t('示例工程'), await seedDoc()),
};

export async function loadInitialProjects(
  source: ProjectStartupSource = projectStartupSource,
): Promise<ProjectMeta[]> {
  const list = await source.list();
  if (list.length > 0 || await source.hasHistory()) return list;
  if (!source.canSeedDemo()) return [];
  return [await source.createDemo()];
}

export function useProjects(): {
  projects: ProjectMeta[] | null;
  refresh: () => Promise<void>;
} {
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const refresh = useCallback(async () => { setProjects(await listProjects()); }, []);
  useEffect(() => {
    void loadInitialProjects().then(setProjects);
  }, []);
  return { projects, refresh };
}
