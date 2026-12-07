import assert from 'node:assert/strict';
import type { ModelMessage } from 'ai';
import { createRunWithCapability, flushRunPersistence } from './store';
import { executeServerPiomoTurn, type ServerPiomoTurnDeps } from './piomo-turn';
import { ToolActivation } from '../../src/agent/tool-activation';
import { TOOL_SCHEMAS } from '../../src/agent/tools';
import type { AgentToolSchema } from '../../src/agent/tool-schema';
import type { PiomoTurnRequest, PiomoTurnStreamEvent } from '../../shared/piomo-agent';
import { resetPiomoSessionsForTest } from '../piomo/resume-store';
import type { ServerRun } from './store-types';
import { ToolFailureTracker } from '../../src/agent/toolFailure';
import { createAcceptanceLoop } from './acceptance-loop';

const searchMediaSchema = TOOL_SCHEMAS.find((schema) => schema.name === 'search_media')!;

function makeRun(): ServerRun {
  return createRunWithCapability({
    projectId: 'piomo-verify-project',
    sessionGeneration: 'gen-1',
    backend: 'piomo',
    provider: 'anthropic',
    model: 'default',
  }).run;
}

function makeInput(run: ServerRun) {
  const activation = {
    current: new ToolActivation(TOOL_SCHEMAS, [], [searchMediaSchema.name]),
    tail: Promise.resolve(),
    followupText: null,
    toolFailures: new ToolFailureTracker(),
    acceptance: createAcceptanceLoop(false, 3),
  };
  const messages: ModelMessage[] = [{ role: 'user', content: 'Find media.' }];
  return {
    run,
    messages,
    instructions: 'You are a video editor agent.',
    schemas: [searchMediaSchema] as readonly AgentToolSchema[],
    model: 'default',
    askOnly: false,
    projectId: 'piomo-verify-project',
    maxInputTokens: 1_000_000,
    maxOutputTokens: 32_768,
    contextWindowTokens: 1_000_000,
    contextWindowEstimated: false,
    signal: new AbortController().signal,
    activation,
    requestIndex: 1,
  };
}

function sequence(events: readonly PiomoTurnStreamEvent[]): ServerPiomoTurnDeps {
  return {
    runTurn: async (_request, emit) => {
      for (const event of events) emit(event);
    },
  };
}

// ── Text turn ────────────────────────────────────────────────────────────────
{
  const run = makeRun();
  const input = makeInput(run);
  const outcome = await executeServerPiomoTurn(input, sequence([
    { type: 'session', sessionId: 'piomo-session-1' },
    { type: 'text-delta', delta: 'I found ', startsMessage: true },
    { type: 'thinking-delta', delta: 'checking', startsMessage: true },
    { type: 'text-delta', delta: 'the clips.' },
    { type: 'done' },
  ]));
  assert.equal(outcome.text, 'I found the clips.', 'text is collected across deltas');
  assert.equal(outcome.continued, false, 'no tool calls means no continuation');
  assert.deepEqual(outcome.messages.map((message) => message.role), ['user', 'assistant']);
  await flushRunPersistence(run);
  assert.equal(run.events.some((event) => event.type === 'text-end'), true, 'text-end event is pushed');
}

// ── Tool turn: display-only events, no browser settlement ───────────────────
{
  const run = makeRun();
  const input = makeInput(run);
  const outcome = await executeServerPiomoTurn(input, sequence([
    { type: 'text-delta', delta: 'Checking the pool.', startsMessage: true },
    {
      type: 'tool-start', callId: 'call-1', name: 'mcp_openchatcut_search_media',
      args: { query: 'clips' },
    },
    {
      type: 'tool-end', callId: 'call-1', name: 'mcp_openchatcut_search_media',
      args: { query: 'clips' }, result: { items: [{ name: 'a.mp4' }] }, success: true,
    },
    { type: 'text-delta', delta: ' Done.' },
    { type: 'done' },
  ]));
  assert.equal(outcome.text, 'Checking the pool. Done.', 'tool calls split assistant text');
  assert.equal(outcome.messages.some((message) => message.role === 'assistant'), true);
  await flushRunPersistence(run);
  const toolResult = run.events.find((event) => event.type === 'tool-result');
  assert.ok(toolResult, 'tool-end becomes a display-only tool-result');
  assert.equal(run.events.some((event) => event.type === 'tool-request'), false,
    'PIOMO executes tools itself; the browser is never asked to run one');
}

// ── Session resume sends only the newest user prompt ────────────────────────
{
  resetPiomoSessionsForTest();
  const requests: PiomoTurnRequest[] = [];
  const deps: ServerPiomoTurnDeps = {
    runTurn: async (request, emit) => {
      requests.push(request);
      emit({ type: 'session', sessionId: 'stable-session' });
      emit({ type: 'text-delta', delta: 'ok', startsMessage: true });
      emit({ type: 'done' });
    },
  };
  const firstRun = makeRun();
  await executeServerPiomoTurn(makeInput(firstRun), deps);
  const secondRun = makeRun();
  const secondInput = { ...makeInput(secondRun), reasoningEffort: 'max' as const };
  secondInput.messages = [
    { role: 'user', content: 'Find media.' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'Now trim it.' },
  ] as ModelMessage[];
  await executeServerPiomoTurn(secondInput, deps);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.sessionId, undefined, 'the first turn cold-starts');
  assert.equal(requests[1]?.sessionId, 'stable-session', 'the second turn resumes the CLI session');
  assert.equal(requests[1]?.reasoningEffort, 'max', 'the turn carries the selected thinking level');
  assert.match(requests[1]?.prompt ?? '', /Now trim it\./);
  assert.doesNotMatch(requests[1]?.prompt ?? '', /Find media\./, 'resume does not re-send old history');
}

console.log('piomo server turn verify passed');
