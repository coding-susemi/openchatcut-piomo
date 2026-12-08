import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Plugin, ViteDevServer } from 'vite';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';
import type { PiomoTurnStreamEvent } from '../../shared/piomo-agent.ts';
import { isolateVerifyHome } from '../../shared/verify-home.ts';
import type { GflowProcessRunner } from '../gflow/types.ts';

const home = await mkdtemp(join(tmpdir(), 'occ-piomo-gflow-'));
const restoreHome = isolateVerifyHome(home);
const fixtureEnv = {
  OPENCHATCUT_DATA_DIR: home,
  OPENCHATCUT_MCP_TOKEN: 'piomo-gflow-verify-token',
  GFLOW_MAX_CREDITS: '6',
  GFLOW_STRICT_ZERO_SPEND: '0',
};
const previousEnv = Object.keys(fixtureEnv).map((key) => [key, process.env[key]] as const);
Object.assign(process.env, fixtureEnv);
const nativeFetch = globalThis.fetch;
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const handlers = new Map<string, Handler>();
const server = createServer((req, res) => {
  const handler = handlers.get(new URL(req.url ?? '/', 'http://localhost').pathname);
  if (handler) handler(req, res);
  else { res.statusCode = 404; res.end(); }
});
const vite = {
  middlewares: { use: (path: string, handler: Handler) => handlers.set(path, handler) },
  config: { logger: console },
} as unknown as ViteDevServer;
function mount(plugin: Plugin) {
  assert.equal(typeof plugin.configureServer, 'function');
  if (typeof plugin.configureServer === 'function') plugin.configureServer.call({} as never, vite);
}

const projectId = 'piomo-gflow-verify';
const editorInstanceId = 'piomo-gflow-editor';
const toolName = 'submit_video';
const mcpToolName = 'mcp_openchatcut_submit_video';
const videoArgs = {
  model: 'gflow', gflowModel: 'veo-lite', gflowMode: 't2v', durationSeconds: 4,
  ratio: '16:9', maxCredits: 6,
};

// Replace only the CLI/model: import the actual per-turn extension and use its
// transport URL and credentials to call the actual MCP server.
async function makeFakeCli(): Promise<string> {
  const js = join(home, 'fake-omo.mjs');
  await writeFile(js, `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    import { Client } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/index.js'))};
    import { StreamableHTTPClientTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js'))};
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    assert.match(prompt, /I approve one gflow video for at most 6 credits/);
    const bridge = await import(pathToFileURL(process.argv[process.argv.indexOf('--extension') + 1]).href);
    let config;
    bridge.default({ registerMcpServer(name, options) {
      assert.equal(name, 'openchatcut');
      config = options;
    } });
    const client = new Client({ name: 'piomo-gflow-fixture', version: '1' });
    const emit = (event) => console.log(JSON.stringify(event));
    const call = (name, args) => client.callTool({ name, arguments: args });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: config.headers },
      }));
      assert.notEqual((await call('target_project', { projectId: ${JSON.stringify(projectId)} })).isError, true);
      const listed = await client.listTools();
      assert.ok(listed.tools.some(({ name }) => name === 'submit_video'), 'live MCP catalog must expose submit_video');
      const session = await call('begin_edit_session', { approvalMode: 'auto' });
      assert.notEqual(session.isError, true, JSON.stringify(session));
      const { editSessionId } = session.structuredContent;
      const args = { ...${JSON.stringify(videoArgs)}, prompt: 'PIOMO capped submit', editSessionId };
      const toolName = ${JSON.stringify(mcpToolName)};
      async function videoCall(toolCallId, arguments_) {
        emit({ type: 'tool_execution_start', toolCallId, toolName, args: arguments_ });
        const result = await call('submit_video', arguments_);
        emit({ type: 'tool_execution_end', toolCallId, toolName, result: result.structuredContent, isError: result.isError });
        return result.structuredContent;
      }
      assert.equal((await videoCall('approval', args)).needs_confirmation, true, 'manual PIOMO mode must override the CLI argument');
      assert.equal((await videoCall('capped', args)).status, 'queued');
      assert.equal((await videoCall('repeat', args)).needs_confirmation, true, 'consent must be one-shot');
      const { maxCredits, ...uncapped } = args;
      assert.equal((await videoCall('uncapped-approval', uncapped)).needs_confirmation, true);
      assert.match((await videoCall('uncapped', uncapped)).error, /maxCredits/);
      assert.notEqual((await call('discard_edit_session', { editSessionId })).isError, true);
      emit({ type: 'agent_end' });
    } finally {
      await client.close();
    }
  `);
  const windows = process.platform === 'win32';
  const path = join(home, windows ? 'fake-omo.cmd' : 'fake-omo.sh');
  await writeFile(path, windows
    ? `@echo off\r\n"${process.execPath}" "%~dp0fake-omo.mjs" %*\r\n`
    : '#!/bin/sh\nexec node "$(dirname "$0")/fake-omo.mjs" "$@"\n', { mode: 0o755 });
  return path;
}

const { closeSqliteProjectStore, storePath } = await import('../storage/sqlite-store.ts');
try {
  const { resetMcpSessionsForTest } = await import('../external-agent/mcp.ts');
  const { jobs, persistJobs } = await import('../plugins/generation-job-store.ts');
  const broker = await import('../external-agent/broker.ts');
  const { readReceipt } = await import('../gflow/receipt-store.ts');
  const { videoGenerationPlugin } = await import('../plugins/video.ts');
  const { externalAgentPlugin } = await import('../plugins/external-agent.ts');
  const { ExternalBridgeRuntime } = await import('../../src/agent/external-bridge-runtime.ts');
  const { externalToolSchemas } = await import('../../src/agent/external-tool-schemas.ts');
  const { makeDraft } = await import('../../src/editor/store.ts');
  const { runPiomoTurn } = await import('./turn-runner.ts');
  const draft = makeDraft({
    version: CURRENT_PROJECT_VERSION, assets: [], mediaFolders: [],
    activeTimelineId: 'tl', timelines: [{
      id: 'tl', name: 'Fixture', order: 0, fps: 30, width: 1920, height: 1080,
      items: [], selectedId: null, trackOrder: [], tracks: {},
    }],
  });
  const runtime = new ExternalBridgeRuntime(projectId, editorInstanceId, () => ({
    commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc,
    getCreativeMode: () => null, getProjectId: () => projectId, templates: [], audio: [],
  }), () => undefined);
  const binding = runtime.binding();
  const dispatches: string[][] = [];
  const runner: GflowProcessRunner = {
    async run(argv) {
      if (argv[0] === 'models') return { code: 0, stderr: '', stdout: JSON.stringify({
        image: { models: [], aspects: [] },
        video: {
          models: [{ name: 'Fixture Veo', aliases: ['veo-lite'], default: true, durations: [4], max_duration: 4 }],
          aspects: [{ ratio: '16:9' }], tiers: [],
        },
      }) };
      if (argv[0] === 'credits') return { code: 0, stderr: '', stdout: '{"credits":10}' };
      assert.equal(argv[0], 'video', 'mock runner must never fall through to another backend');
      dispatches.push([...argv]);
      // Stop at dispatch; no generated media or real gflow process is needed.
      return { code: 28, stderr: '', stdout: '{"status":"fail","charged":"no"}' };
    },
  };
  const posts: Record<string, unknown>[] = [];

  async function assertQueued(id: string, prompt: string, count: number) {
    const job = jobs.get(id);
    assert.ok(job, 'the returned job ID must identify a real server queue entry');
    assert.equal(job.params.projectId, projectId);
    assert.equal(job.provider, 'gflow');
    assert.equal(job.toolName, toolName);
    for (let i = 0; i < 400 && (job.status !== 'failed' || job.resuming); i++) await delay(10);
    assert.equal(job.status, 'failed', 'the mock ends the job without generating media');
    assert.equal(readReceipt(id)?.state, 'failed');
    assert.equal(readReceipt(id)?.maxCredits, videoArgs.maxCredits);
    assert.equal(posts.length, count, 'only the confirmed, capped calls can post');
    assert.equal(posts.at(-1)?.operationId, id);
    assert.equal(posts.at(-1)?.maxCredits, videoArgs.maxCredits);
    assert.equal(dispatches.length, count, 'one mock generation dispatch per queued request');
    const argv = dispatches.at(-1)!;
    assert.deepEqual(argv.slice(0, 2), ['video', 't2v']);
    assert.equal(argv[argv.indexOf('--max-credits') + 1], '6');
    assert.equal(argv.includes('--no-max-credits'), false);
    assert.equal(argv.at(-1), prompt);
  }

  try {
    assert.ok(storePath().toLowerCase().startsWith(home.toLowerCase()));
    mount(externalAgentPlugin());
    mount(videoGenerationPlugin({ gflowRunner: runner } as Parameters<typeof videoGenerationPlugin>[0]));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    globalThis.fetch = async (input, init) => {
      assert.equal(input, '/generate/video', 'the editor fixture only permits local video POSTs');
      posts.push(JSON.parse(String(init?.body)));
      return nativeFetch(origin + input, init);
    };

    const begun = await runtime.execute('begin_edit_session', { approvalMode: 'manual' }, binding) as { editSessionId: string };
    const args = { ...videoArgs, prompt: 'Agent capped submit', editSessionId: begun.editSessionId };
    const pending = await runtime.execute(toolName, args, binding) as { confirmationId: string; needs_confirmation: boolean };
    assert.equal(pending.needs_confirmation, true);
    assert.equal(posts.length, 0, 'before user consent there is no submission');
    await runtime.confirmRealTool(pending.confirmationId, true);
    const accepted = await runtime.execute(toolName, args, binding) as { jobId: string; status: string };
    assert.equal(accepted.status, 'queued', JSON.stringify(accepted));
    await assertQueued(accepted.jobId, args.prompt, 1);
    const repeat = await runtime.execute(toolName, args, binding) as { needs_confirmation: boolean };
    assert.equal(repeat.needs_confirmation, true, 'a repeat must not reuse the first approval');
    assert.equal(posts.length, 1);
    await runtime.execute('discard_edit_session', { editSessionId: begun.editSessionId }, binding);

    await broker.registerEditor(projectId, editorInstanceId, binding.baseRevision, externalToolSchemas());
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const events: PiomoTurnStreamEvent[] = [];
    let videoCalls = 0;
    // Simulate the renderer's broker poll/settle loop, not its tool dispatch.
    const editor = async () => {
      while (!signal.aborted) {
        const call = await broker.nextEditorCall(projectId, editorInstanceId, binding.baseRevision, signal);
        if (!call) continue;
        const result = await runtime.execute(call.name, call.arguments, call.binding, signal);
        if (call.name === toolName && (++videoCalls === 1 || videoCalls === 4)) {
          assert.ok(result && typeof result === 'object' && 'confirmationId' in result,
            `PIOMO call ${videoCalls} must wait for manual consent, got ${JSON.stringify(result)}`);
          assert.equal(typeof result.confirmationId, 'string');
          assert.equal(posts.length, videoCalls === 1 ? 1 : 2, 'confirmation itself must not submit');
          await runtime.confirmRealTool(result.confirmationId as string, true);
        }
        assert.equal(broker.settleEditorCall(call.id, 'applied', result), true);
      }
    };
    const cli = await makeFakeCli();
    const turn = runPiomoTurn(cli, {
      requestId: 'piomo-gflow', model: 'default', system: '', projectId,
      prompt: 'I approve one gflow video for at most 6 credits.', approvalMode: 'manual',
    }, `${origin}/api/external-mcp/mcp`, fixtureEnv.OPENCHATCUT_MCP_TOKEN, (event) => events.push(event), signal)
      .finally(() => controller.abort());
    const editorLoop = editor().catch((error: unknown) => { controller.abort(); throw error; });
    const completed = await Promise.allSettled([turn, editorLoop]);
    for (const result of completed) if (result.status === 'rejected') throw result.reason;
    assert.deepEqual(events.filter((event) => event.type === 'error'), []);
    assert.equal(events.at(-1)?.type, 'done');
    const capped = events.find((event) => event.type === 'tool-end' && event.callId === 'capped');
    assert.ok(capped?.type === 'tool-end' && capped.success && capped.name === mcpToolName);
    assert.equal(videoCalls, 5);
    const result = capped.result as { jobId: string; status: string };
    assert.equal(result.status, 'queued');
    assert.notEqual(result.jobId, accepted.jobId);
    await assertQueued(result.jobId, 'PIOMO capped submit', 2);
    assert.equal(jobs.size, 2, 'repeat and uncapped attempts must create no server jobs');
    console.log('IS-7: Agent and PIOMO each queued and dispatched one capped gflow video; no duplicate or uncapped dispatch; zero real credits');
  } finally {
    globalThis.fetch = nativeFetch;
    await resetMcpSessionsForTest();
    broker.resetExternalAgentBrokerForTest();
    await runtime.disconnect();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    // Wait for the mock workers to finish persisting on assertion failures too.
    for (let i = 0; i < 400 && [...jobs.values()].some((job) => job.resuming); i++) await delay(10);
    for (const job of jobs.values()) clearTimeout(job.expiryTimer);
    await persistJobs();
  }
} finally {
  closeSqliteProjectStore();
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  restoreHome();
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
}
