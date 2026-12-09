import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { PlayerRef } from '@remotion/player';
import { useT } from '../i18n/locale';
import { pendingAutosaveAfterObservation, recoverFailedAutosave } from '../persist/autosaveRecovery';
import { acknowledgeIngestedGenerationResults } from '../persist/jobRegistryStore';
import { createGenerationResumeWake, reconcileProjectGenerationJobs } from '../generate/projectGenerationResume';
import {
  flushProjectSaves,
  hasPendingProjectSaves,
  hasProjectSaveFailure,
  loadProject,
  saveProject,
} from '../persist/projectStore';
import type { ProjectSaveResult } from '../persist/projectStoreCoordinators';
import { showAppToast } from '../ui/appToast';
import { registerStorageSaveBarrier } from '../persist/storageRelocation';
import { flushChatWritesChecked } from '../persist/chat-persist';
import type { EditorCommands } from './store';
import type { ProjectDoc, TimelineState } from './types';
import type { SnapshotReader } from './sessionStore';

type MutableRef<T> = { current: T };

interface EditorProjectPersistenceOptions {
  projectId: string;
  doc: ProjectDoc;
  content: SnapshotReader<ProjectDoc>;
  activeTimelineId: string;
  commands: Pick<EditorCommands, 'addAsset'>;
  stateRef: MutableRef<TimelineState>;
  docRef: MutableRef<ProjectDoc>;
  playerRef: MutableRef<PlayerRef | null>;
  flushBeforeLeaveRef: MutableRef<() => Promise<boolean>>;
  ensureGenerationSavedRef: MutableRef<() => Promise<boolean>>;
  onHome: () => void;
}

interface PendingSave {
  projectId: string;
  doc: ProjectDoc;
}

function usePendingSaveQueue(): {
  unsavedRef: MutableRef<PendingSave | null>;
  enqueuePendingSave: () => Promise<ProjectSaveResult> | null;
} {
  const t = useT();
  const unsavedRef = useRef<PendingSave | null>(null);
  const latestSaveAttemptRef = useRef(0);
  const saveFailureShownRef = useRef(false);
  const observeSave = useCallback((result: ProjectSaveResult): void => {
    if (result.status === 'failed') {
      if (!saveFailureShownRef.current) {
        showAppToast(t('工程保存失败。请重试；在保存成功前不会关闭或切换工程。'), { error: true });
        saveFailureShownRef.current = true;
      }
      return;
    }
    saveFailureShownRef.current = false;
  }, [t]);
  const enqueuePendingSave = useCallback((): Promise<ProjectSaveResult> | null => {
    const pending = unsavedRef.current;
    if (!pending) return null;
    unsavedRef.current = null;
    const attempt = ++latestSaveAttemptRef.current;
    const saving = saveProject(pending.projectId, pending.doc);
    void saving.then((result) => {
      if (result.status === 'failed') {
        unsavedRef.current = recoverFailedAutosave({
          currentUnsaved: unsavedRef.current,
          failedSnapshot: pending,
          failedAttempt: attempt,
          latestEnqueuedAttempt: latestSaveAttemptRef.current,
        });
      } else if (result.status === 'saved') {
        void acknowledgeIngestedGenerationResults(pending.projectId, pending.doc.assets ?? []);
      }
      observeSave(result);
    });
    return saving;
  }, [observeSave]);
  return { unsavedRef, enqueuePendingSave };
}

/** Establish the hydration baseline before listening; session notifications never enter this queue. */
export function subscribeEditorAutosave(
  projectId: string, content: SnapshotReader<ProjectDoc>, pending: MutableRef<PendingSave | null>, enqueue: () => unknown,
) {
  let previous = { projectId, doc: content.getSnapshot() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = content.subscribe(() => {
    const next = { projectId, doc: content.getSnapshot() };
    const dirty = pendingAutosaveAfterObservation(previous, next);
    previous = next;
    if (!dirty) return;
    pending.current = dirty;
    clearTimeout(timer);
    timer = setTimeout(enqueue, 500);
  });
  return () => { stop(); clearTimeout(timer); };
}

function useEditorAutosave(projectId: string, content: SnapshotReader<ProjectDoc>): () => Promise<boolean> {
  const t = useT();
  const { unsavedRef, enqueuePendingSave } = usePendingSaveQueue();
  useLayoutEffect(() => subscribeEditorAutosave(projectId, content, unsavedRef, enqueuePendingSave),
    [content, enqueuePendingSave, projectId, unsavedRef]);
  const flushBeforeLeave = useCallback(async (): Promise<boolean> => {
    enqueuePendingSave();
    const result = await flushProjectSaves(projectId);
    if (!result.ok) {
      showAppToast(t('工程仍未保存，已阻止离开。请继续编辑以重试保存。'), { error: true });
      return false;
    }
    return true;
  }, [enqueuePendingSave, projectId, t]);
  useBrowserSaveGuards(projectId, enqueuePendingSave);
  return flushBeforeLeave;
}

function useBrowserSaveGuards(projectId: string, enqueuePendingSave: () => unknown): void {
  useEffect(() => {
    const flushWithoutWaiting = (): void => {
      enqueuePendingSave();
      void flushProjectSaves(projectId);
    };
    const blockUnfinishedSave = (event: BeforeUnloadEvent): void => {
      enqueuePendingSave();
      if (!hasPendingProjectSaves(projectId) && !hasProjectSaveFailure(projectId)) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', blockUnfinishedSave);
    window.addEventListener('pagehide', flushWithoutWaiting);
    return () => {
      window.removeEventListener('beforeunload', blockUnfinishedSave);
      window.removeEventListener('pagehide', flushWithoutWaiting);
      flushWithoutWaiting();
    };
  }, [enqueuePendingSave, projectId]);
}

function useGenerationJobResume(
  projectId: string,
  doc: ProjectDoc,
  commands: Pick<EditorCommands, 'addAsset'>,
  stateRef: MutableRef<TimelineState>,
  docRef: MutableRef<ProjectDoc>,
  ensureSaved: () => Promise<boolean>,
): () => Promise<void> {
  const wakeRef = useRef<ReturnType<typeof createGenerationResumeWake> | null>(null);
  const initialSnapshot = useRef({ projectId, assets: doc.assets ?? [], acknowledged: false });
  const wake = useCallback(() => wakeRef.current?.wake() ?? Promise.resolve(), []);
  useLayoutEffect(() => {
    let alive = true;
    // EditorRoute mounts with a loaded project snapshot. Later acknowledgements
    // come only from successful autosaves, never from a still-dirty render.
    if (initialSnapshot.current.projectId !== projectId) {
      initialSnapshot.current = { projectId, assets: docRef.current.assets ?? [], acknowledged: false };
    }
    const loaded = initialSnapshot.current;
    const resume = createGenerationResumeWake(async () => {
      if (!loaded.acknowledged) {
        await acknowledgeIngestedGenerationResults(projectId, loaded.assets);
        loaded.acknowledged = true;
      }
      if (alive) await reconcileProjectGenerationJobs(projectId, {
        getState: () => stateRef.current,
        commands,
        isCurrent: () => alive,
        ensureSaved,
      });
    });
    wakeRef.current = resume;
    const timer = window.setInterval(() => { void wake(); }, 5000);
    void wake();
    return () => {
      alive = false;
      resume.stop();
      wakeRef.current = null;
      window.clearInterval(timer);
    };
  }, [projectId, commands, stateRef, docRef, ensureSaved, wake]);
  useEffect(() => { void wake(); }, [doc, wake]);
  return wake;
}

function useActiveTimelineSeek(activeTimelineId: string, playerRef: MutableRef<PlayerRef | null>): void {
  const firstTimelineRef = useRef(true);
  useEffect(() => {
    if (firstTimelineRef.current) {
      firstTimelineRef.current = false;
      return;
    }
    playerRef.current?.seekTo(0);
  }, [activeTimelineId, playerRef]);
}

export function useEditorProjectPersistence({
  projectId,
  doc,
  content,
  activeTimelineId,
  commands,
  stateRef,
  docRef,
  playerRef,
  flushBeforeLeaveRef,
  ensureGenerationSavedRef,
  onHome,
}: EditorProjectPersistenceOptions): { handleHome: () => Promise<void>; resumeGeneration: () => Promise<void> } {
  const flushBeforeLeave = useEditorAutosave(projectId, content);
  useEffect(() => registerStorageSaveBarrier(async () => {
    if (!await flushBeforeLeave()) return false;
    await flushChatWritesChecked(projectId);
    return true;
  }), [flushBeforeLeave, projectId]);
  const ensureGenerationSaved = useCallback(async () => {
    if (!await flushBeforeLeaveRef.current()) return false;
    // An empty route may open before it has any durable project document.
    return (await loadProject(projectId)) !== null;
  }, [flushBeforeLeaveRef, projectId]);
  useLayoutEffect(() => {
    flushBeforeLeaveRef.current = flushBeforeLeave;
    ensureGenerationSavedRef.current = ensureGenerationSaved;
  }, [flushBeforeLeaveRef, flushBeforeLeave, ensureGenerationSavedRef, ensureGenerationSaved]);
  const resumeGeneration = useGenerationJobResume(projectId, doc, commands, stateRef, docRef, ensureGenerationSaved);
  useActiveTimelineSeek(activeTimelineId, playerRef);

  const handleHome = useCallback(async (): Promise<void> => {
    if (await flushBeforeLeave()) onHome();
  }, [flushBeforeLeave, onHome]);

  return { handleHome, resumeGeneration };
}
