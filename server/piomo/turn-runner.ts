import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PiomoTurnRequest, PiomoTurnStreamEvent } from '../../shared/piomo-agent.ts';
import { piomoCommand } from './command.ts';

const MCP_SERVER_NAME = 'openchatcut';

/**
 * The turn is a fresh CLI process, so the rules have to be in the prompt: the
 * editor tools arrive through the turn's private MCP server, and the CLI's own
 * shell/file tools must not touch the checkout or the user's files.
 */
const PIOMO_RUNTIME_RULES = [
  'You are the built-in Agent inside the OpenChatCut video editor, driving the currently open project',
  'through the "openchatcut" MCP server. The editor tools are named mcp_openchatcut_<tool>',
  '(for example mcp_openchatcut_begin_edit_session); use tool_search when they are not listed yet.',
  'Do not use shell, file or code-execution tools: only the editor MCP tools are supported ways to',
  'read or change the project. Call begin_edit_session before editing, keep its editSessionId for',
  'every editor tool call, and finish with review_edit_session. Never end a turn with an edit',
  'session still open: call review_edit_session when the edit is ready, or discard_edit_session if',
  'you are abandoning the work, erroring out, or stopping for any other reason.',
  'Session setup is once per turn: call target_project at most once, then begin_edit_session at most',
  'once. If it reports a session is already active, reuse that session. If a call fails with a stale',
  'binding, call target_project exactly once more to rebind, then continue where you stopped.',
  'Run live-project tools (import_media, render and export) BEFORE begin_edit_session: they change',
  'stored project state, which invalidates an open draft by design.',
].join(' ');

interface PendingToolUse {
  readonly name: string;
  readonly args: unknown;
}

export interface PiomoTranslateState {
  assistantOpen: boolean;
  messageStarted: boolean;
  lastError: string | null;
  readonly pendingTools: Map<string, PendingToolUse>;
}

export function createPiomoTranslateState(): PiomoTranslateState {
  return { assistantOpen: false, messageStarted: false, lastError: null, pendingTools: new Map() };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Translates one parsed senpi JSON event line into display events. Exported for verify tests. */
export function translatePiomoLine(
  line: Record<string, unknown>,
  state: PiomoTranslateState,
): PiomoTurnStreamEvent[] {
  const events: PiomoTurnStreamEvent[] = [];
  if (line.type === 'session') {
    const sessionId = text(line.id);
    if (sessionId) events.push({ type: 'session', sessionId });
    return events;
  }
  if (line.type === 'message_start') {
    const message = record(line.message);
    if (message?.role === 'assistant') {
      state.assistantOpen = true;
      state.messageStarted = false;
    }
    return events;
  }
  if (line.type === 'message_update') {
    const update = record(line.assistantMessageEvent);
    if (!update) return events;
    if (update.type === 'text_delta' && text(update.delta)) {
      events.push({
        type: 'text-delta',
        delta: text(update.delta),
        ...(state.assistantOpen && !state.messageStarted ? { startsMessage: true as const } : {}),
      });
      state.messageStarted = true;
    } else if (update.type === 'thinking_delta' && text(update.delta)) {
      events.push({
        type: 'thinking-delta',
        delta: text(update.delta),
        ...(state.assistantOpen && !state.messageStarted ? { startsMessage: true as const } : {}),
      });
      state.messageStarted = true;
    }
    return events;
  }
  if (line.type === 'message_end') {
    const message = record(line.message);
    if (message?.role !== 'assistant') return events;
    state.assistantOpen = false;
    const errorMessage = text(message.errorMessage);
    if (errorMessage) {
      state.lastError = errorMessage.slice(0, 2000);
      events.push({ type: 'error', message: state.lastError });
    }
    const usage = record(message.usage);
    const inputTokens = number(usage?.input);
    if (inputTokens > 0) {
      const contextWindowTokens = number(usage?.contextUsage) || number(usage?.contextWindowTokens);
      events.push({
        type: 'context-usage',
        inputTokens,
        outputTokens: number(usage?.output),
        cacheReadTokens: number(usage?.cacheRead),
        ...(contextWindowTokens > 0 ? { contextWindowTokens } : {}),
      });
    }
    return events;
  }
  if (line.type === 'tool_execution_start') {
    const callId = text(line.toolCallId);
    const name = text(line.toolName) || 'unknown';
    const args = line.args ?? null;
    if (!callId) return events;
    state.pendingTools.set(callId, { name, args });
    events.push({ type: 'tool-start', callId, name, args });
    return events;
  }
  if (line.type === 'tool_execution_end') {
    const callId = text(line.toolCallId);
    if (!callId) return events;
    const pending = state.pendingTools.get(callId);
    state.pendingTools.delete(callId);
    events.push({
      type: 'tool-end',
      callId,
      name: text(line.toolName) || pending?.name || 'unknown',
      args: pending?.args ?? null,
      result: line.result ?? null,
      success: line.isError !== true,
    });
    return events;
  }
  if (line.type === 'agent_end') {
    const failure = record(line.failure);
    const reason = text(failure?.reason) || text(failure?.code);
    if (reason && !state.lastError) {
      state.lastError = 'PIOMO could not finish this turn.';
      events.push({ type: 'error', message: state.lastError });
    }
    events.push({ type: 'done' });
  }
  return events;
}

/** The private MCP declaration this turn hands the CLI. Exported for verify tests. */
export function piomoMcpBridgeSource(
  mcpUrl: string,
  mcpToken: string,
  approvalMode?: 'manual' | 'auto',
): string {
  const headers: Record<string, string> = {
    Authorization: 'Bearer ' + mcpToken,
    'x-openchatcut-mcp-client': 'piomo-builtin',
  };
  if (approvalMode) headers['x-openchatcut-approval-mode'] = approvalMode;
  return [
    'export default function (pi) {',
    '  pi.registerMcpServer(' + JSON.stringify(MCP_SERVER_NAME) + ', {',
    '    type: "http",',
    '    url: ' + JSON.stringify(mcpUrl) + ',',
    '    headers: ' + JSON.stringify(headers, null, 2) + ',',
    '    lifecycle: "eager",',
    '    startupTimeoutMs: 15000,',
    '    requestTimeoutMs: 120000,',
    '    exposure: "auto",',
    '  });',
    '}',
    '',
  ].join('\n');
}

/**
 * Terminates the spawned CLI and everything it started. On Windows the process
 * is a .cmd shim run through cmd.exe, so killing cmd.exe alone leaves the CLI
 * (and its MCP connection) alive after the user pressed Stop.
 */
function killTurnTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const { error, status } = spawnSync(
      'taskkill',
      ['/pid', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' },
    );
    if (!error && status === 0) return;
  }
  child.kill();
}

/**
 * Runs one PIOMO turn as a fresh subprocess. Tool execution happens inside
 * PIOMO's own MCP client against /api/external-mcp/mcp, so this only spawns,
 * feeds the prompt on stdin, and translates JSON events.
 */
export async function runPiomoTurn(
  piomoPath: string,
  request: PiomoTurnRequest,
  mcpUrl: string,
  mcpToken: string,
  emit: (event: PiomoTurnStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const dir = await mkdtemp(join(tmpdir(), 'occ-piomo-'));
  const systemPath = join(dir, 'system-prompt.txt');
  const bridgePath = join(dir, 'openchatcut-bridge.mjs');
  const systemPrompt = request.system ? PIOMO_RUNTIME_RULES + '\n\n' + request.system : PIOMO_RUNTIME_RULES;
  await Promise.all([
    writeFile(systemPath, systemPrompt, 'utf8'),
    writeFile(bridgePath, piomoMcpBridgeSource(mcpUrl, mcpToken, request.approvalMode), 'utf8'),
  ]);
  const sessionId = request.sessionId?.trim() || randomUUID();
  const args = [
    '-p', '-',
    '--mode', 'json',
    '--session-id', sessionId,
    '--append-system-prompt', systemPath,
    '--extension', bridgePath,
    '--no-extensions',
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
  ];
  if (request.model && request.model !== 'default') args.push('--model', request.model);
  if (request.reasoningEffort) args.push('--thinking', request.reasoningEffort);
  const command = piomoCommand(piomoPath, args);
  const child = spawn(command.executable, command.args, {
    env: process.env,
    cwd: dir,
    windowsHide: true,
    windowsVerbatimArguments: command.windowsVerbatimArguments,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = createPiomoTranslateState();
  let stderrTail = '';
  const forwardAbort = () => killTurnTree(child);
  signal.addEventListener('abort', forwardAbort, { once: true });
  const stderr = createInterface({ input: child.stderr, crlfDelay: Infinity });
  stderr.on('line', (line) => {
    stderrTail = (stderrTail + line + '\n').slice(-8000);
  });
  try {
    child.stdin.on('error', () => { /* the CLI may exit before reading stdin */ });
    child.stdin.end(request.prompt, 'utf8');
  } catch {
    // Fall through to the exit handling below.
  }
  let done = false;
  const emitChecked = (event: PiomoTurnStreamEvent): void => {
    if (event.type === 'done') done = true;
    emit(event);
  };
  let spawnError: Error | null = null;
  child.on('error', (error) => { spawnError = error; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const shaped = record(parsed);
    if (!shaped) continue;
    for (const event of translatePiomoLine(shaped, state)) emitChecked(event);
    if (done) break;
  }
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal }));
  });
  signal.removeEventListener('abort', forwardAbort);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  if (signal.aborted) return;
  if (spawnError) throw spawnError;
  if (exit.code !== 0 && !state.lastError) {
    const detail = stderrTail.trim().split(/\r?\n/).slice(-6).join('\n');
    emit({ type: 'error', message: detail ? 'PIOMO exited with an error: ' + detail : 'PIOMO exited before the turn completed.' });
  }
  if (!done) {
    if (!state.lastError && exit.code === 0) {
      emit({ type: 'error', message: 'PIOMO turn ended without a terminal event.' });
    }
    emit({ type: 'done' });
  }
}
