import { kvDel as idbDel, kvGet, kvGet as idbGet, kvSet, kvSet as idbSet } from './sharedKv';
import { flushChatWrites, serializeChatWrite } from './chat-persist';
import {
  agentSessionGenerationMatches,
  agentSessionWriteGeneration,
  currentAgentSessionGeneration,
} from './agentSessionGeneration';
import type { LlmProvider } from '../../shared/llm-providers';

// ── Ordered per-project chat-history persistence ──────────────────────────
// Stored decoupled from the doc so a chat write never rewrites the timeline (and
// vice-versa). `messages` = the rendered rows; `llm` = provider-neutral AI SDK
// model history. Kept as unknown[] here so this layer stays agnostic of the
// agent types; optional metadata lets the agent migrate older Anthropic history
// and safely remove provider-specific reasoning when the user switches vendors.
const chatKey = (id: string, generation = 'legacy') => generation === 'legacy'
  ? `chat:${id}`
  : `agent-session-chat:${id}:${generation}`;
const MAX_CHAT_SERVER_RUN_TURN_IDS = 256;

export interface PersistedChat {
  messages: unknown[];
  llm: unknown[];
  changeLog?: unknown[];
  contextUsage?: unknown;
  llmFormat?: 'ai-sdk-v1';
  llmProvider?: LlmProvider;
  toolFailures?: unknown;
  sessionGeneration?: string;
  serverRunTurnIds?: string[];
}

export function isPersistedChat(v: unknown): v is PersistedChat {
  return !!v && typeof v === 'object'
    && Array.isArray((v as { messages?: unknown }).messages)
    && Array.isArray((v as { llm?: unknown }).llm);
}

/** Chat load outcome. "missing" (nothing stored, or a fresh session
 * generation) is a legitimate empty chat; "unreadable" means stored bytes
 * exist but this read failed — hydrating an empty session then would let the
 * next persist overwrite a real conversation. */
export type ChatLoadResult =
  | { readonly status: 'ok'; readonly chat: PersistedChat }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' };

export async function loadChatResult(projectId: string): Promise<ChatLoadResult> {
  let raw: unknown;
  let generation: Awaited<ReturnType<typeof currentAgentSessionGeneration>>;
  try {
    await flushChatWrites(projectId);
    generation = await currentAgentSessionGeneration(projectId);
    // The server store is authoritative after serverization (chat survives
    // origin/browser changes); kvGet falls back to local IndexedDB offline.
    raw = await kvGet<unknown>(chatKey(projectId, generation));
  } catch {
    // Transient read failure — NOT "there is no chat".
    return { status: 'unreadable' };
  }
  if (raw === undefined || raw === null) return { status: 'missing' };
  if (!isPersistedChat(raw)) return { status: 'unreadable' };
  // A stored chat from an older session generation is intentionally not shown:
  // the generation bump IS the "start a fresh conversation" record.
  if (!agentSessionGenerationMatches(raw.sessionGeneration, generation)) return { status: 'missing' };
  return { status: 'ok', chat: raw };
}

export async function loadChat(projectId: string): Promise<PersistedChat | null> {
  const result = await loadChatResult(projectId);
  return result.status === 'ok' ? result.chat : null;
}

function serverRunTurnIds(chat: unknown): string[] {
  if (!isPersistedChat(chat) || !Array.isArray(chat.serverRunTurnIds)) return [];
  return chat.serverRunTurnIds.filter((id): id is string => typeof id === 'string')
    .slice(-MAX_CHAT_SERVER_RUN_TURN_IDS);
}

export function saveChat(projectId: string, chat: PersistedChat): Promise<void> {
  const generation = agentSessionWriteGeneration(projectId);
  return serializeChatWrite(projectId, async () => {
    const sessionGeneration = await generation;
    const key = chatKey(projectId, sessionGeneration);
    const priorIds = serverRunTurnIds(await kvGet<unknown>(key));
    await kvSet(key, {
      ...chat,
      ...(priorIds.length ? { serverRunTurnIds: priorIds } : {}),
      sessionGeneration,
    });
  }, () => saveChat(projectId, chat));
}

export function saveServerRunChat(
  projectId: string,
  runId: string,
  chat: PersistedChat,
): Promise<boolean> {
  const generation = agentSessionWriteGeneration(projectId);
  return serializeChatWrite(projectId, async () => {
    const sessionGeneration = await generation;
    const key = chatKey(projectId, sessionGeneration);
    const existing = await kvGet<unknown>(key);
    const priorIds = serverRunTurnIds(existing);
    if (priorIds.includes(runId)) return false;
    const nextRunIds = [...priorIds, runId].slice(-MAX_CHAT_SERVER_RUN_TURN_IDS);
    await kvSet(key, { ...chat, serverRunTurnIds: nextRunIds, sessionGeneration });
    const stored = await kvGet<unknown>(key);
    if (!serverRunTurnIds(stored).includes(runId)) {
      throw new Error('Server run model history could not be persisted.');
    }
    return true;
  }, () => saveServerRunChat(projectId, runId, chat));
}

export function clearChat(projectId: string): Promise<void> {
  return serializeChatWrite(projectId, async () => {
    const generation = await currentAgentSessionGeneration(projectId);
    await idbDel(chatKey(projectId, generation));
  }, () => clearChat(projectId));
}

// ── Creative mode: which skill is active for a project.
// A UI/session preference, kept OUT of the undo-able ProjectDoc; one id per project. ──
const creativeModeKey = (id: string) => `creative-mode:${id}`;

export async function loadCreativeMode(projectId: string): Promise<string | null> {
  try {
    const raw = await idbGet<unknown>(creativeModeKey(projectId));
    return typeof raw === 'string' && raw ? raw : null;
  } catch {
    return null;
  }
}

export async function saveCreativeMode(projectId: string, skillId: string | null): Promise<void> {
  try {
    if (skillId) await idbSet(creativeModeKey(projectId), skillId);
    else await idbDel(creativeModeKey(projectId));
  } catch {
    /* ignore persist failures; the session still works in-memory */
  }
}
