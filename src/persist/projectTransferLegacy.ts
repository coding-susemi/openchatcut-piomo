// Legacy openchatcut-project@1 envelope parsing and staging. The streaming v2
// path in projectTransfer.ts owns the publication boundary; this module only
// validates and stages an envelope's media before it is published.
import type { ProjectDoc } from '../editor/types';
import {
  isPersistedChat, migrateProjectDoc,
  type PersistedChat, type ProjectMigrationOptions,
} from './projectStore';
import { sanitizePortableChat } from './projectChatTransfer';
import {
  createMediaBlobImportNamespace, discardMediaBlobImport, stageMediaBlobImport,
  type StagedMediaBlobImportEntry,
} from './mediaBlobStore';
import {
  arrayBufferBlobPart, base64ToBytes, MAX_MEDIA_ENTRY_BYTES,
} from './projectTransferStream';
import { sanitizePortableProjectDoc } from './portableProject';
import type { AgentRuntimeSnapshot } from './agentRuntimeStore';
import type { StoredProposalRecord } from './proposalStore';

export const PROJECT_EXPORT_FORMAT = 'openchatcut-project@1';
export const MEDIA_PREFIX = '/media/uploads/';

export interface ProjectMediaEntry {
  src: string;
  name: string;
  mime: string;
  bytes: number;
  sourceRevision?: string;
  sourceSize?: number;
  sourceModifiedAt?: number;
  dataBase64: string;
}

export interface ProjectEnvelope {
  format: typeof PROJECT_EXPORT_FORMAT;
  name: string;
  exportedAt: string;
  doc: ProjectDoc;
  chat?: PersistedChat;
  creativeMode?: string;
  media: ProjectMediaEntry[];
}

export interface StagedProjectImport {
  name: string;
  doc: ProjectDoc;
  chat?: PersistedChat;
  creativeMode?: string;
  carriedSrcs: string[];
  mediaRestored: number;
  mediaImport?: {
    namespace: string;
    entries: StagedMediaBlobImportEntry[];
  };
  runtime?: AgentRuntimeSnapshot;
  proposal?: StoredProposalRecord;
}

/** Upload list segment safety determination (same rules as server/media-dir isSafeUploadName, implemented on the browser side). */
export function isSafeMediaName(name: string): boolean {
  if (!name || name.startsWith('.')) return false;
  return !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

export function rewriteProjectMediaSrcs(doc: ProjectDoc, replacements: ReadonlyMap<string, string>): ProjectDoc {
  if (replacements.size === 0) return doc;
  const rewritten = structuredClone(doc);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (typeof item === 'string') value[index] = replacements.get(item) ?? item;
        else visit(item);
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(record)) {
      if (typeof item === 'string') record[key] = replacements.get(item) ?? item;
      else visit(item);
    }
  };
  visit(rewritten);
  return rewritten;
}

function isMediaEntry(v: unknown): v is ProjectMediaEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Partial<ProjectMediaEntry>;
  return typeof e.src === 'string' && e.src.startsWith(MEDIA_PREFIX) && isSafeMediaName(e.src.slice(MEDIA_PREFIX.length))
    && typeof e.name === 'string' && isSafeMediaName(e.name)
    && typeof e.mime === 'string'
    && typeof e.bytes === 'number' && e.bytes > 0 && e.bytes <= MAX_MEDIA_ENTRY_BYTES
    && (e.sourceRevision === undefined || typeof e.sourceRevision === 'string')
    && (e.sourceSize === undefined || (typeof e.sourceSize === 'number' && Number.isFinite(e.sourceSize)))
    && (e.sourceModifiedAt === undefined || (typeof e.sourceModifiedAt === 'number' && Number.isFinite(e.sourceModifiedAt)))
    && typeof e.dataBase64 === 'string' && e.dataBase64.length > 0;
}

/** Boundary check: The imported file is an untrusted input. doc goes through migrateProjectDoc (the same gate as IDB reading). */
export function parseProjectEnvelope(
  text: string,
  migrationOptions?: ProjectMigrationOptions,
): { envelope: ProjectEnvelope } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: '不是合法的 JSON 文件' };
  }
  if (!raw || typeof raw !== 'object') return { error: '文件内容不是对象' };
  const r = raw as Record<string, unknown>;
  if (r.format !== PROJECT_EXPORT_FORMAT) {
    return { error: `格式不识别(需要 ${PROJECT_EXPORT_FORMAT})` };
  }
  if (typeof r.name !== 'string' || !r.name.trim()) return { error: '缺工程名' };
  const migratedDoc = migrateProjectDoc(r.doc, migrationOptions);
  if (!migratedDoc) return { error: '工程数据(doc)校验不通过' };
  const doc = sanitizePortableProjectDoc(migratedDoc);
  if (!Array.isArray(r.media)) return { error: '工程包缺媒体清单' };
  if (!r.media.every(isMediaEntry)) return { error: '工程包媒体条目校验不通过' };
  const media = r.media;
  const chat = isPersistedChat(r.chat) ? sanitizePortableChat(r.chat) : undefined;
  const creativeMode = typeof r.creativeMode === 'string' && r.creativeMode ? r.creativeMode : undefined;
  return {
    envelope: {
      format: PROJECT_EXPORT_FORMAT,
      name: r.name.trim(),
      exportedAt: typeof r.exportedAt === 'string' ? r.exportedAt : '',
      doc,
      ...(chat ? { chat } : {}),
      ...(creativeMode ? { creativeMode } : {}),
      media,
    },
  };
}

export async function stageLegacyEnvelope(envelope: ProjectEnvelope): Promise<StagedProjectImport> {
  const namespace = createMediaBlobImportNamespace();
  const stagedEntries: StagedMediaBlobImportEntry[] = [];
  const stagedByTarget = new Map<string, StagedMediaBlobImportEntry>();
  const replacements = new Map<string, string>();
  let mediaRestored = 0;
  try {
    for (const entry of envelope.media) {
      if (replacements.has(entry.src)) throw new Error(`工程包媒体 src 重复: ${entry.src}`);
      const bytes = base64ToBytes(entry.dataBase64);
      if (bytes.byteLength !== entry.bytes) throw new Error(`工程包媒体大小不匹配: ${entry.name}`);
      const blob = new Blob([arrayBufferBlobPart(bytes)], { type: entry.mime });
      const staged = await stageMediaBlobImport(namespace, entry.src, blob, {
        name: entry.name,
        mime: entry.mime,
        sourceRevision: entry.sourceRevision,
        sourceSize: entry.sourceSize,
        sourceModifiedAt: entry.sourceModifiedAt,
      });
      const sameTarget = stagedByTarget.get(staged.src);
      if (sameTarget && sameTarget.sha256 !== staged.sha256) {
        throw new Error(`工程包媒体安全名称冲突: ${staged.src}`);
      }
      if (!sameTarget) {
        stagedByTarget.set(staged.src, staged);
        stagedEntries.push(staged);
      }
      replacements.set(entry.src, staged.src);
      mediaRestored += 1;
    }
    const carriedSrcs = [...new Set(replacements.values())];
    return {
      name: envelope.name,
      doc: sanitizePortableProjectDoc(rewriteProjectMediaSrcs(envelope.doc, replacements)),
      ...(envelope.chat ? { chat: sanitizePortableChat(envelope.chat) } : {}),
      ...(envelope.creativeMode ? { creativeMode: envelope.creativeMode } : {}),
      carriedSrcs,
      mediaRestored,
      mediaImport: { namespace, entries: stagedEntries },
    };
  } catch (error) {
    try {
      await discardMediaBlobImport(namespace);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], '工程包解析失败，临时媒体清理也失败');
    }
    throw error;
  }
}
