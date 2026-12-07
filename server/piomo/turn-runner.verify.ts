import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPiomoTranslateState,
  piomoMcpBridgeSource,
  runPiomoTurn,
  translatePiomoLine,
} from './turn-runner';
import type { PiomoTurnStreamEvent } from '../../shared/piomo-agent';

// ── Event translation ─────────────────────────────────────────────────────────
{
  const state = createPiomoTranslateState();
  const events: PiomoTurnStreamEvent[] = [];
  const push = (line: Record<string, unknown>): void => {
    events.push(...translatePiomoLine(line, state));
  };
  push({ type: 'session', id: 'session-1' });
  push({ type: 'message_start', message: { role: 'assistant' } });
  push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Editing' } });
  push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' the clip.' } });
  push({
    type: 'message_end',
    message: { role: 'assistant', usage: { input: 120, output: 8, cacheRead: 40 } },
  });
  push({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'mcp_openchatcut_status', args: { a: 1 } });
  push({
    type: 'tool_execution_end', toolCallId: 't1', toolName: 'mcp_openchatcut_status',
    result: { ok: true }, isError: false,
  });
  push({ type: 'agent_end', messages: [] });

  assert.deepEqual(events[0], { type: 'session', sessionId: 'session-1' });
  assert.equal(events.filter((event) => event.type === 'text-delta').length, 2, 'both deltas survive');
  const firstDelta = events.find((event) => event.type === 'text-delta');
  assert.equal(firstDelta && 'startsMessage' in firstDelta && firstDelta.startsMessage, true,
    'the first delta of an assistant message opens a paragraph');
  const usage = events.find((event) => event.type === 'context-usage');
  assert.equal(usage && 'inputTokens' in usage ? usage.inputTokens : 0, 120, 'usage is reported');
  const toolEnd = events.find((event) => event.type === 'tool-end');
  assert.equal(toolEnd && 'success' in toolEnd ? toolEnd.success : false, true, 'tool result is forwarded');
  assert.equal(events.at(-1)?.type, 'done', 'agent_end terminates the turn');
}

// ── Error line ───────────────────────────────────────────────────────────────
{
  const state = createPiomoTranslateState();
  const events = translatePiomoLine({
    type: 'message_end',
    message: { role: 'assistant', errorMessage: 'authentication_failed: sign in again' },
  }, state);
  assert.equal(events[0]?.type, 'error', 'assistant errorMessage becomes an error event');
  assert.match(JSON.stringify(events), /authentication_failed/);
}

// ── Private MCP bridge ───────────────────────────────────────────────────────
{
  const source = piomoMcpBridgeSource('http://127.0.0.1:5199/api/external-mcp/mcp', 'secret', 'auto');
  assert.match(source, /registerMcpServer\("openchatcut"/);
  assert.match(source, /Bearer secret/);
  assert.match(source, /x-openchatcut-approval-mode/);
  assert.match(source, /"auto"/);
}

// ── End-to-end subprocess contract (fake CLI, no model call) ─────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'piomo-verify-'));
  const fakePath = join(dir, 'fake-omo.mjs');
  const promptPath = join(dir, 'prompt.txt');
  writeFileSync(fakePath, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const sys = readFileSync(args[args.indexOf('--append-system-prompt') + 1], 'utf8');",
    "const ext = readFileSync(args[args.indexOf('--extension') + 1], 'utf8');",
    "const thinking = args.includes('--thinking') ? args[args.indexOf('--thinking') + 1] : '';",
    "if (!sys.includes('OpenChatCut') || !ext.includes('registerMcpServer')) process.exit(9);",
    "let prompt = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { prompt += chunk; });",
    "process.stdin.on('end', () => {",
    "  writeFileSync(process.env.PIOMO_VERIFY_PROMPT, prompt, 'utf8');",
    "  const lines = [",
    "    { type: 'session', id: 'fake-session' },",
    "    { type: 'message_start', message: { role: 'assistant' } },",
    "    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'PIOMO-OK' } },",
    "    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' THINKING=' + thinking } },",
    "    { type: 'message_end', message: { role: 'assistant', usage: { input: 10, output: 2 } } },",
    "    { type: 'agent_end', messages: [] },",
    "  ];",
    "  for (const line of lines) console.log(JSON.stringify(line));",
    "});",
  ].join('\n'), 'utf8');
  const executable = process.platform === 'win32' ? join(dir, 'fake-omo.cmd') : join(dir, 'fake-omo.sh');
  writeFileSync(executable, process.platform === 'win32'
    ? '@echo off\r\nnode "%~dp0fake-omo.mjs" %*\r\n'
    : '#!/bin/sh\nexec node "$(dirname "$0")/fake-omo.mjs" "$@"\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(executable, 0o755);
  process.env.PIOMO_VERIFY_PROMPT = promptPath;
  const events: PiomoTurnStreamEvent[] = [];
  let promptText = '';
  try {
    await runPiomoTurn(executable, {
      requestId: 'verify-1',
      system: 'OpenChatCut editor test prompt',
      prompt: 'hello from verify',
      projectId: 'project-1',
      approvalMode: 'auto',
      reasoningEffort: 'xhigh',
    }, 'http://127.0.0.1:5199/api/external-mcp/mcp', 'token-1', (event) => events.push(event), new AbortController().signal);
    promptText = readFileSync(promptPath, 'utf8');
  } finally {
    delete process.env.PIOMO_VERIFY_PROMPT;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(promptText, 'hello from verify', 'the user prompt travels over stdin, not the command line');
  assert.equal(events.some((event) => event.type === 'text-delta' && event.delta === 'PIOMO-OK'), true);
  assert.equal(
    events.some((event) => event.type === 'text-delta' && event.delta === ' THINKING=xhigh'),
    true,
    'the selected reasoning effort reaches the CLI as --thinking',
  );
  assert.equal(events.at(-1)?.type, 'done', 'the subprocess turn reaches a terminal event');
}

console.log('piomo turn-runner verify passed');
