import { hydrateCommandDocument, storedCommandDocument } from '../editor/commandPersistence';
export { loadProjectThumb, saveProjectThumb } from './projectThumbStore';
export { flushChatWrites } from './chat-persist';
export {
  clearChat, isPersistedChat, loadChat, loadChatResult, loadCreativeMode,
  saveChat, saveCreativeMode, saveServerRunChat,
} from './projectStoreChat';
export type { ChatLoadResult, PersistedChat } from './projectStoreChat';
import { resetChatWriteQueues } from './chat-persist';
import type { ProjectDoc, TimelineState } from '../editor/types';
import { CURRENT_PROJECT_VERSION, PROJECT_TIMEBASE } from '../../shared/project-version';
import { v8Timeline } from './migrations/v3-to-v8';
import { projectMasterUris } from '../../shared/project-master-uris';
import {
  kvGet as idbGet,
  kvKeys as idbKeys,
  kvSet as idbSet,
  kvPurgeProject,
  resetSharedKvMemory,
} from './sharedKv';
import { resetAgentSessionGenerationMemory } from './agentSessionGeneration';
import { clearProjectSessionPrefs } from './sessionPrefs';
import { dedupeAssets, normalizeTimelineTracks } from './migrations/normalize';
import {
  runProjectMigrations,
  type ProjectMigrationOptions,
  type ProjectMigrationProgress,
} from './migrations';
import { clearSemanticVectors } from '../media/semantic-search/vectorStore';
import {
  ProjectIndexCoordinator,
  SaveCoordinator,
  type ProjectFlushResult,
  type ProjectIndexMutation,
  type ProjectMeta,
  type ProjectSaveResult,
} from './projectStoreCoordinators';

// Server-backed multi-project store with an IndexedDB cache. The server store is
// shared by every local browser and dev port; Node checks use a memory fallback.
const INDEX_KEY = 'projects';
const projectKey = (id: string) => `project:${id}`;


async function persistProjectSnapshot(
  id: string,
  doc: ProjectDoc,
): Promise<{ saved: boolean; indexUpdated: boolean }> {
  try {
    await idbSet(projectKey(id), v8Snapshot(doc));
  } catch {
    return { saved: false, indexUpdated: false };
  }
  try {
    const indexUpdated = await mutateProjectIndex((index) => {
      if (!index.some((meta) => meta.id === id)) return { next: null, value: false };
      const updatedAt = now();
      return {
        next: index.map((meta) => (meta.id === id ? { ...meta, updatedAt } : meta)),
        value: true,
      };
    });
    return { saved: true, indexUpdated };
  } catch {
    return { saved: true, indexUpdated: false };
  }
}

export const projectSaveCoordinator = new SaveCoordinator(persistProjectSnapshot);

function v8Snapshot(doc: ProjectDoc): ProjectDoc {
  return projectMasterUris({ ...doc, version: CURRENT_PROJECT_VERSION, timebase: PROJECT_TIMEBASE, timelines: doc.timelines.map(tl => v8Timeline(tl)) });
}

/** Test helper: wipe in-memory fallback (no-op when IDB is real). */
export function resetProjectStoreMemory(): void {
  projectSaveCoordinator.reset();
  projectIndexCoordinator.reset();
  resetChatWriteQueues();
  resetSharedKvMemory();
  resetAgentSessionGenerationMemory();
}

const tlId = () => `tl_${newId()}`;

/** wrap a single timeline into a one-sequence project (new projects + migration). */
export function docFromTimeline(ts: TimelineState, name = '序列 1'): ProjectDoc {
  const id = tlId();
  const { assets = [], ...state } = ts;
  const timeline = normalizeTimelineTracks({ ...state, id, name, order: 0 });
  return v8Snapshot({
    version: CURRENT_PROJECT_VERSION,
    assets: dedupeAssets(assets),
    mediaFolders: [],
    timelines: [timeline],
    activeTimelineId: id,
  });
}

/** The sole public boundary for persisted documents, imports, templates and snapshots. */
export function migrateProjectDoc(v: unknown, options?: ProjectMigrationOptions): ProjectDoc | null {
  return runProjectMigrations(v, options)?.doc ?? null;
}

export type { ProjectMigrationOptions, ProjectMigrationProgress };

async function readIndexStore(): Promise<ProjectMeta[]> {
  const raw = await idbGet<unknown>(INDEX_KEY);
  return Array.isArray(raw) ? (raw as ProjectMeta[]).filter((m) => m && typeof m.id === 'string') : [];
}

export const projectIndexCoordinator = new ProjectIndexCoordinator(
  readIndexStore,
  (index) => idbSet(INDEX_KEY, index),
);

function readIndex(): Promise<ProjectMeta[]> {
  return projectIndexCoordinator.read();
}

function mutateProjectIndex<T>(
  operation: (current: ProjectMeta[]) => ProjectIndexMutation<T> | Promise<ProjectIndexMutation<T>>,
): Promise<T> {
  return projectIndexCoordinator.mutate(operation);
}

/** Projects for the dashboard / agent, newest-edited first.
 * Soft-deleted projects are hidden unless `includeDeleted: true`. */
export async function listProjects(opts?: { includeDeleted?: boolean }): Promise<ProjectMeta[]> {
  try {
    const all = await readIndex();
    const filtered = opts?.includeDeleted ? all : all.filter((m) => !m.deletedAt);
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

/** Whether this shared store has ever contained a project, even if the user deleted all of them. */
export async function hasProjectHistory(): Promise<boolean> {
  try {
    return (await idbKeys()).includes(INDEX_KEY);
  } catch {
    return false;
  }
}

/**
 * The original persistent bytes of the project, without migration. Only for those who want to rescue asset references when the document cannot be read.
 * Use the back-up path—normally use loadProject when reading projects.
 */
export async function loadRawProject(id: string): Promise<unknown> {
  try {
    return await idbGet<unknown>(projectKey(id));
  } catch {
    return null;
  }
}

export async function loadProject(id: string, options?: ProjectMigrationOptions): Promise<ProjectDoc | null> {
  try {
    const raw = await idbGet<unknown>(projectKey(id));
    const doc = migrateProjectDoc(raw, options);
    return doc && hydrateCommandDocument(doc);
  } catch {
    return null;
  }
}

/** Editor-entry load result: "missing" (no stored document — an empty project
 * is legitimate) is distinct from "unreadable" (stored bytes exist but the
 * read or migration failed). The editor must never open an unreadable project
 * as empty: the 500ms autosave would overwrite the real data. */
export type ProjectLoadResult =
  | { readonly status: 'ok'; readonly doc: ProjectDoc }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' };

export async function loadProjectForEditing(
  id: string,
  options?: ProjectMigrationOptions,
): Promise<ProjectLoadResult> {
  let raw: unknown;
  try {
    raw = await idbGet<unknown>(projectKey(id));
  } catch {
    // Transient read failure is NOT "no document" — block editing, retry later.
    return { status: 'unreadable' };
  }
  if (raw === undefined || raw === null) return { status: 'missing' };
  const doc = migrateProjectDoc(raw, options);
  return doc ? { status: 'ok', doc: hydrateCommandDocument(doc) } : { status: 'unreadable' };
}

/** Capture and enqueue a project's document; writes for the same project never overlap. */
export function saveProject(id: string, doc: ProjectDoc): Promise<ProjectSaveResult> {
  return projectSaveCoordinator.enqueue(id, storedCommandDocument(doc, id));
}

export function flushProjectSaves(projectId: string | 'all' = 'all'): Promise<ProjectFlushResult> {
  return projectSaveCoordinator.flush(projectId);
}

export function hasPendingProjectSaves(projectId?: string): boolean {
  return projectSaveCoordinator.hasPending(projectId);
}

export function hasProjectSaveFailure(projectId?: string): boolean {
  return projectSaveCoordinator.hasFailure(projectId);
}

export async function createProject(
  name: string,
  doc: ProjectDoc,
  opts?: { description?: string },
): Promise<ProjectMeta> {
  const meta: ProjectMeta = {
    id: newId(),
    name,
    updatedAt: now(),
    ...(opts?.description ? { description: opts.description } : {}),
  };
  await idbSet(projectKey(meta.id), v8Snapshot(doc));
  await mutateProjectIndex((index) => ({
    next: [meta, ...index.filter((entry) => entry.id !== meta.id)],
    value: undefined,
  }));
  return meta;
}

export async function renameProject(id: string, name: string): Promise<void> {
  await mutateProjectIndex((index) => {
    if (!index.some((meta) => meta.id === id)) return { next: null, value: undefined };
    const updatedAt = now();
    return {
      next: index.map((meta) => (meta.id === id ? { ...meta, name, updatedAt } : meta)),
      value: undefined,
    };
  });
}

export async function updateProjectMeta(
  id: string,
  patch: { name?: string; description?: string | null },
): Promise<ProjectMeta | null> {
  return mutateProjectIndex((index) => {
    const entry = index.find((meta) => meta.id === id);
    if (!entry) return { next: null, value: null };
    const next: ProjectMeta = {
      ...entry,
      updatedAt: now(),
      ...(typeof patch.name === 'string' && patch.name.trim() ? { name: patch.name.trim() } : {}),
    };
    if (patch.description === null) delete next.description;
    else if (typeof patch.description === 'string') next.description = patch.description;
    return {
      next: index.map((meta) => (meta.id === id ? next : meta)),
      value: next,
    };
  });
}

export async function duplicateProject(id: string, name?: string): Promise<ProjectMeta | null> {
  const doc = await loadProject(id);
  if (!doc) return null;
  // Allow duplicating soft-deleted sources too (copy is active).
  const src = (await readIndex()).find((m) => m.id === id);
  const copyName = (name?.trim() || `[Copy] ${src?.name ?? '工程'}`);
  return createProject(copyName, doc, src?.description ? { description: src.description } : undefined);
}

/** Soft-delete: hide from dashboard/list; data kept for restore_project. */
export async function deleteProject(id: string): Promise<void> {
  await mutateProjectIndex((index) => {
    if (!index.some((meta) => meta.id === id)) return { next: null, value: undefined };
    const deletedAt = now();
    return {
      next: index.map((meta) => (
        meta.id === id ? { ...meta, deletedAt, updatedAt: deletedAt } : meta
      )),
      value: undefined,
    };
  });
}

/** Undo a soft delete. */
export async function restoreProject(id: string): Promise<ProjectMeta | null> {
  return mutateProjectIndex((index) => {
    const entry = index.find((meta) => meta.id === id);
    if (!entry) return { next: null, value: null };
    const next: ProjectMeta = { ...entry, updatedAt: now() };
    delete next.deletedAt;
    return {
      next: index.map((meta) => (meta.id === id ? next : meta)),
      value: next,
    };
  });
}

export interface ProjectPurgeOptions {
  /** Test/server seam; browsers default to the semantic IndexedDB cleanup. */
  semanticCleanup?: (scopeId: string) => Promise<void>;
}

async function clearProjectSemanticVectors(id: string, options?: ProjectPurgeOptions): Promise<void> {
  if (options?.semanticCleanup) {
    await options.semanticCleanup(id);
    return;
  }
  if (typeof indexedDB !== 'undefined') await clearSemanticVectors(id);
}

/** Permanently remove project bytes and every project-owned persistence sidecar.
 * Media cleanup remains outside this storage boundary. */
export async function purgeProject(id: string, options?: ProjectPurgeOptions): Promise<void> {
  projectSaveCoordinator.invalidate(id);
  await projectSaveCoordinator.flush(id);
  await clearProjectSemanticVectors(id, options);
  await kvPurgeProject(id);
  await mutateProjectIndex((index) => ({
    next: index.filter((meta) => meta.id !== id),
    value: undefined,
  }));
  clearProjectSessionPrefs(id);
}

/** All project:<id> ids of documents (including orphans outside the index - smoke/old test remnants).*/
export async function listProjectDocIds(): Promise<string[]> {
  try {
    return (await idbKeys()).filter((k) => k.startsWith('project:')).map((k) => k.slice('project:'.length));
  } catch {
    return [];
  }
}

const now = () => Date.now();
const newId = () =>
  (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `p_${now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;

// Auto-name new empty projects with a generated adjective/noun combination.
const ADJ = ['流光', '静默', '暖阳', '深蓝', '轻盈', '锋利', '柔和', '斑斓', '清冽', '灼热', '朦胧', '澄澈'];
const NOUN = ['序曲', '航迹', '棱镜', '潮汐', '织机', '回响', '飞羽', '砂丘', '苔原', '穹顶', '流域', '星图'];
export function randomProjectName(): string {
  const pick = (a: string[]) => a[Math.floor(Math.random() * a.length)];
  return `${pick(ADJ)}${pick(NOUN)}`;
}
