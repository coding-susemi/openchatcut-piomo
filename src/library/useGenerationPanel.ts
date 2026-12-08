import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MediaAsset } from '../editor/types';
import { patchTrackedJob, registerTrackedJob } from '../persist/jobRegistryStore';
import {
  editDraft, initialDraft, panelCapabilities, panelRequest, poolImages, reconcileDraft, type DraftEdit,
} from './generationPanelModel';
import { jobFromProgress, jobFromResponse, panelPost, type PanelJob } from './generationPanelJob';

export interface GenerationPanelOptions {
  projectId: string;
  assets: readonly MediaAsset[];
  offlineAssetIds?: ReadonlySet<string>;
  /** Reserve the originating operation before the one and only paid POST (project import integration). */
  beforeSubmit?: (operationId: string, projectId: string, body: object) => Promise<void>;
}

export function useGenerationPanel({ projectId, assets, offlineAssetIds, beforeSubmit }: GenerationPanelOptions) {
  const [draft, setDraft] = useState(initialDraft);
  const [cap, setCap] = useState(() => panelCapabilities(null));
  const [loading, setLoading] = useState(true);
  const [job, setJob] = useState<PanelJob>({ state: 'idle' });
  const [checking, setChecking] = useState(false);
  const [probe, setProbe] = useState(0);
  const submitLock = useRef(false);
  const checkLock = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(55_000)]);
    const probeStatus = async () => {
      let raw: unknown = null;
      try {
        const response = await fetch('/api/gflow/status', { cache: 'no-store', signal });
        if (response.ok) raw = await response.json();
      } catch { /* Offline, incompatible and missing status all fail closed. */ }
      if (controller.signal.aborted) return;
      const next = panelCapabilities(raw);
      setCap(next);
      setDraft(d => editDraft(d, {}, next));
      setLoading(false);
    };
    void probeStatus();
    return () => controller.abort();
  }, [probe]);

  const images = useMemo(() => poolImages(assets, offlineAssetIds), [assets, offlineAssetIds]);
  // A removed/relinked source must not inherit approval for the old bytes.
  const frameSignature = JSON.stringify([draft.initial, draft.end, draft.reference].map(id => {
    const a = images.find(image => image.id === id);
    return a && [id, a.src, a.sourceRevision];
  }));
  const [approvedFrames, setApprovedFrames] = useState('');
  const stableApproval = draft.approved && approvedFrames === frameSignature;
  if (draft.approved && !stableApproval) {
    setDraft({ ...draft, approved: false, revision: draft.revision + 1 });
  }

  const request = panelRequest(draft, cap, projectId, images);
  const locked = !['idle', 'completed', 'failedBeforeSubmit'].includes(job.state);
  const canApprove = !loading && !locked && cap.ready && draft.mode !== 'broll'
    && Number.isSafeInteger(draft.maxCredits) && draft.maxCredits > 0;
  const canSubmit = !loading && !locked && !!request && (draft.mode === 'broll' || stableApproval);
  const edit = (patch: DraftEdit) => {
    setDraft(d => editDraft(d, patch, cap));
    setJob(j => j.state === 'failedBeforeSubmit' || j.state === 'completed' ? { state: 'idle' } : j);
  };
  const refresh = () => {
    setLoading(true);
    setDraft(d => editDraft(d, {}, cap));
    setProbe(n => n + 1);
  };
  const approve = (checked: boolean) => {
    setApprovedFrames(frameSignature);
    setDraft(d => ({ ...d, approved: canApprove && checked }));
  };

  const submit = async () => {
    if (!canSubmit || !request || submitLock.current) return;
    submitLock.current = true;
    const operationId = crypto.randomUUID();
    setJob({ state: 'submitting', operationId });
    setDraft(d => ({ ...d, approved: false }));
    const body = { ...request.body, operationId };
    let posted = false;
    let reserved = false;
    try {
      await beforeSubmit?.(operationId, projectId, body);
      if (!mounted.current) return;
      await registerTrackedJob({
        projectId, operationId, jobId: operationId, status: 'submitting', provider: 'gflow',
        toolName: request.route === '/generate/image' ? 'submit_image' : 'submit_video',
        timestamps: { submittedAt: Date.now() },
      });
      reserved = true;
      if (!mounted.current) return;
      posted = true;
      const response = await panelPost(request.route, body);
      const next = jobFromResponse(response.status, response.data, operationId);
      if (mounted.current) setJob(next);
      if (next.state === 'failedBeforeSubmit') {
        await patchTrackedJob(projectId, operationId, {
          status: 'failed', retryClass: 'provider-terminal', error: next.detail,
        });
      }
    } catch {
      if (mounted.current) setJob({ state: posted ? 'outcomeUnknown' : 'failedBeforeSubmit', operationId });
    } finally {
      submitLock.current = false;
      if (reserved && !posted) {
        await patchTrackedJob(projectId, operationId, { status: 'failed', retryClass: 'provider-terminal' });
      }
    }
  };

  const checkProgress = useCallback(async () => {
    const id = job.operationId;
    if (!id || checkLock.current) return;
    checkLock.current = true;
    setChecking(true);
    try {
      const r = await panelPost('/generate/progress', { target: 'generation', action: 'status', jobIds: [id], projectId });
      if (mounted.current) setJob(jobFromProgress(r.status === 200 ? r.data : null, id, projectId));
    } catch {
      if (mounted.current) setJob({ state: 'outcomeUnknown', operationId: id });
    } finally {
      checkLock.current = false;
      if (mounted.current) setChecking(false);
    }
  }, [job.operationId, projectId]);
  useEffect(() => {
    if (job.state !== 'queued' && job.state !== 'running') return;
    const id = window.setTimeout(() => { void checkProgress(); }, 2500);
    return () => window.clearTimeout(id);
  }, [job, checkProgress]);

  return { draft: { ...reconcileDraft(draft, cap), approved: stableApproval }, cap, loading, images, job,
    canApprove, canSubmit, locked, checking, edit, refresh, approve, submit, checkProgress };
}
export type GenerationPanelController = ReturnType<typeof useGenerationPanel>;
