import type { ModelMessage } from 'ai';
import { runServerPiomoTurn } from '../plugins/piomo-agent';
import type { PiomoTurnRequest, PiomoTurnStreamEvent } from '../../shared/piomo-agent';
import { isPiomoReasoningEffort, type PiomoReasoningEffort } from '../../shared/piomo-agent';
import {
  estimateTextTokens,
  prepareContext,
  serializeMessagesForPrompt,
} from '../../src/agent/context-compaction';
import { summarizeConversation } from '../../src/agent/context-summary';
import { compactToolResultForModel } from '../../src/agent/tool-result-compaction';
import type { AgentToolSchema } from '../../src/agent/tool-schema';
import { codexToolHistoryEntry } from '../../src/agent/codex/tool-history';
import type { AgentContextUsage } from '../../src/agent/context-compaction';
import {
  persistServerCheckpoint,
  pushRunEvent,
  recordServerContextUsage,
  type ServerRun,
} from './store';
import { digestToolArgs } from './store-values';
import { flushTextEvents, flushThinkingEvents, serverRunTextMetadata, type ActivationState } from './executor';
import {
  piomoSessionKey,
  forgetPiomoSession,
  recallPiomoSession,
  rememberPiomoSession,
} from '../piomo/resume-store.ts';

const PIOMO_TURN_TIMEOUT_MS = 600_000;

export interface ServerPiomoTurnInput {
  readonly run: ServerRun;
  readonly messages: readonly ModelMessage[];
  readonly instructions: string;
  readonly schemas: readonly AgentToolSchema[];
  readonly model: string;
  readonly askOnly: boolean;
  readonly projectId: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowTokens: number;
  readonly contextWindowEstimated: boolean;
  readonly signal: AbortSignal;
  readonly activation: ActivationState;
  readonly requestIndex: number;
  readonly reasoningEffort?: PiomoReasoningEffort | null;
  readonly approvalMode?: 'manual' | 'auto';
}

function usageFromPiomoEvent(
  event: Extract<PiomoTurnStreamEvent, { type: 'context-usage' }>,
  prepared: { usage: AgentContextUsage },
  requestIndex: number,
): AgentContextUsage {
  return {
    ...prepared.usage,
    inputTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    cacheReadTokens: event.cacheReadTokens,
    requestIndex,
    attemptIndex: 0,
    isEstimated: event.inputTokens === undefined || event.outputTokens === undefined,
  };
}

/** One PIOMO turn used as the context-summary model call. */
async function summarizeWithPiomo(
  input: ServerPiomoTurnInput,
  prompt: string,
  maxOutputTokens: number,
  systemPrompt: string,
): Promise<string> {
  const requestId = 'summary-' + input.run.id + '-' + input.requestIndex + '-' + crypto.randomUUID().slice(0, 8);
  let text = '';
  await runServerPiomoTurn(
    { requestId, system: systemPrompt, prompt, projectId: input.projectId, model: input.model },
    (event) => {
      if (event.type === 'text-delta') text += event.delta;
    },
    input.signal,
  );
  if (!text.trim()) throw new Error('PIOMO context summary returned no text.');
  return text.slice(0, maxOutputTokens * 4);
}

/** The CLI already holds earlier messages, so a resumed turn sends only the newest user prompt. */
function latestUserPrompt(messages: readonly ModelMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') return serializeMessagesForPrompt([messages[index]]);
  }
  return serializeMessagesForPrompt([...messages]);
}

/** Opens a new display paragraph between two assistant messages around a tool call. */
export function piomoMessageSeparator(tail: string): string {
  if (!tail) return '';
  if (tail.endsWith('\n\n')) return '';
  return tail.endsWith('\n') ? '\n' : '\n\n';
}

async function preparePiomoContext(
  input: ServerPiomoTurnInput,
): Promise<Awaited<ReturnType<typeof prepareContext>>> {
  const prepared = await prepareContext({
    messages: [...input.messages],
    system: input.instructions,
    modelId: input.model,
    contextWindowTokens: input.contextWindowTokens,
    contextWindowEstimated: input.contextWindowEstimated,
    maxInputTokens: input.maxInputTokens,
    maxOutputTokens: input.maxOutputTokens,
    requestOverheadTokens: estimateTextTokens(JSON.stringify(input.schemas)),
    summarize: (messages) => summarizeConversation(
      messages,
      input.contextWindowTokens,
      input.maxInputTokens,
      input.maxOutputTokens,
      (prompt: string, maxOutputTokens: number, systemPrompt?: string) => {
        if (!systemPrompt) throw new Error('Context summary system prompt is unavailable.');
        return summarizeWithPiomo(input, prompt, maxOutputTokens, systemPrompt);
      },
    ),
  });
  if (prepared.checkpoint) {
    await persistServerCheckpoint(input.run, prepared.checkpoint);
  }
  return prepared;
}

export interface ServerPiomoTurnDeps {
  readonly runTurn?: (
    request: PiomoTurnRequest,
    emit: (event: PiomoTurnStreamEvent) => void,
    signal: AbortSignal,
  ) => Promise<void>;
}

/**
 * Run one Agent turn through the server-side PIOMO executor.
 *
 * Like Claude Code, PIOMO's own MCP client calls OpenChatCut's MCP server
 * directly and executes tools itself (each turn is launched with a private
 * extension declaring this instance's /api/external-mcp/mcp). There is no
 * tool-execution bridge and no result settlement: tool-start/tool-end events
 * below are display-only, and the calls run as an independent external-MCP
 * agent session against the live project.
 */
export async function executeServerPiomoTurn(
  input: ServerPiomoTurnInput,
  deps: ServerPiomoTurnDeps = {},
): Promise<{
  messages: ModelMessage[];
  text: string;
  continued: boolean;
  followupText: string | null;
  hitMaxTokens: boolean;
}> {
  const prepared = await preparePiomoContext(input);
  const activeSchemas = input.activation.current.schemas();
  const requestId = 'run-' + input.run.id + '-' + input.requestIndex;
  pushRunEvent(input.run, 'text-start', {});
  let text = '';
  let pending = '';
  let pendingThinking = '';
  let thinkingTail = '';
  let done = false;
  let errorMessage: string | null = null;
  const toolHistory: ModelMessage[] = [];
  const pendingArgs = new Map<string, unknown>();
  let cliSessionId: string | null = null;
  const resumeKey = piomoSessionKey({
    projectId: input.projectId,
    sessionGeneration: input.run.sessionGeneration,
    model: input.model,
  });
  if (prepared.usage.compacted) forgetPiomoSession(resumeKey);
  const resumeSessionId = prepared.usage.compacted ? null : recallPiomoSession(resumeKey);

  const emit = (event: PiomoTurnStreamEvent): void => {
    switch (event.type) {
      case 'text-delta': {
        const delta = event.startsMessage
          ? piomoMessageSeparator(text) + event.delta
          : event.delta;
        text += delta;
        pending = flushTextEvents(input.run, pending + delta, false);
        break;
      }
      case 'thinking-delta': {
        const delta = event.startsMessage
          ? piomoMessageSeparator(thinkingTail) + event.delta
          : event.delta;
        thinkingTail = (thinkingTail + delta).slice(-2);
        pendingThinking = flushThinkingEvents(input.run, pendingThinking + delta, false);
        break;
      }
      case 'tool-start':
        // Display-only: PIOMO already executed the call through its own MCP client.
        pendingArgs.set(event.callId, event.args);
        break;
      case 'tool-end': {
        const args = pendingArgs.get(event.callId) ?? event.args;
        pendingArgs.delete(event.callId);
        toolHistory.push(codexToolHistoryEntry(
          { name: event.name, args },
          { success: event.success, result: event.result },
        ));
        pushRunEvent(input.run, 'tool-result', {
          toolCallId: event.callId,
          toolName: event.name,
          argsDigest: digestToolArgs((args ?? {}) as Record<string, unknown>),
          ...(event.success
            ? { result: compactToolResultForModel(event.result) }
            : { error: 'PIOMO tool call failed.' }),
        });
        break;
      }
      case 'context-usage':
        recordServerContextUsage(
          input.run,
          usageFromPiomoEvent(event, prepared, input.requestIndex),
          activeSchemas.length,
          JSON.stringify(activeSchemas).length,
        );
        break;
      case 'error':
        errorMessage = event.message;
        break;
      case 'done':
        done = true;
        break;
      case 'session':
        cliSessionId = event.sessionId;
        break;
      default:
        break;
    }
  };

  let turnError: unknown = null;
  const runTurn = deps.runTurn ?? runServerPiomoTurn;
  const attempt = async (sessionId: string | null): Promise<void> => {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    input.signal.addEventListener('abort', forwardAbort, { once: true });
    try {
      await withTimeout(runTurn(
        {
          requestId,
          system: input.instructions,
          prompt: sessionId
            ? latestUserPrompt(prepared.messages)
            : serializeMessagesForPrompt([...prepared.messages]),
          projectId: input.projectId,
          model: input.model,
          ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
          ...(input.reasoningEffort && isPiomoReasoningEffort(input.reasoningEffort)
            ? { reasoningEffort: input.reasoningEffort } : {}),
          ...(sessionId ? { sessionId } : {}),
        },
        emit,
        controller.signal,
      ), PIOMO_TURN_TIMEOUT_MS, () => controller.abort());
    } catch (error) {
      turnError = error;
    } finally {
      input.signal.removeEventListener('abort', forwardAbort);
    }
  };
  await attempt(resumeSessionId);
  // A session the CLI cannot load fails before producing anything: fall back to
  // a cold start with the full history rather than surfacing a stale transcript.
  if (resumeSessionId && !input.signal.aborted && !text && !toolHistory.length && !done) {
    forgetPiomoSession(resumeKey);
    turnError = null;
    errorMessage = null;
    cliSessionId = null;
    pendingArgs.clear();
    await attempt(null);
  }
  if (turnError || errorMessage || !done) forgetPiomoSession(resumeKey);
  else if (cliSessionId) rememberPiomoSession(resumeKey, cliSessionId);
  flushTextEvents(input.run, pending, true);
  flushThinkingEvents(input.run, pendingThinking, true);
  pushRunEvent(input.run, 'text-end', serverRunTextMetadata(text));
  if (turnError) throw turnError;
  if (errorMessage) throw new Error(errorMessage);
  if (!done) throw new Error('PIOMO turn ended without a terminal event.');
  const messages: ModelMessage[] = [
    ...prepared.messages,
    ...(text ? [{ role: 'assistant', content: text } as ModelMessage] : []),
    ...toolHistory,
  ];
  return {
    messages,
    text,
    continued: false,
    followupText: input.activation.followupText,
    hitMaxTokens: false,
  };
}

function withTimeout(promise: Promise<void>, timeoutMs: number, onTimeout: () => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error('PIOMO turn timed out after ' + Math.round(timeoutMs / 1000) + 's.'));
    }, timeoutMs);
    promise.then(
      () => { clearTimeout(timer); resolve(); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}
