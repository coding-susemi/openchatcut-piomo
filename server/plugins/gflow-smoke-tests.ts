// Desktop smoke hook: a missing/degraded /api/gflow/status must not abort the
// rest of the smoke (notably the external MCP check). Imported by
// gflow-plugin.verify.ts; fetch is stubbed, Electron is never loaded.
import assert from 'node:assert/strict';
import { runDesktopSmokeProbe } from '../../desktop/smoke-probe.ts';

const INFERENCE = {
  version: 3,
  asr: { available: true },
  semantic: { available: true },
  clap: { available: true },
  rhythm: { available: true },
  hardware: {
    gpus: [],
    cpu: { logicalCores: 8, totalMemoryBytes: 16 * 1024 ** 3 },
    hardwareAcceleration: true,
  },
};

function smokeWindow(): Parameters<typeof runDesktopSmokeProbe>[1] {
  return {
    webContents: {
      executeJavaScript: async (script: string) => {
        if (script.includes('selectDirectory')) return 'function';
        if (script.includes('updates?.check')) return 'function';
        if (script.includes('getCapabilities')) return INFERENCE;
        throw new Error(`unexpected smoke script: ${script}`);
      },
      getBackgroundThrottling: () => false,
    },
  } as unknown as Parameters<typeof runDesktopSmokeProbe>[1];
}

async function runSmoke(status: Response | Error): Promise<string[]> {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.OPENCHATCUT_MCP_TOKEN;
  process.env.OPENCHATCUT_MCP_TOKEN = 'verify-smoke-token';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url.endsWith('/api/keys')) return new Response('{}', { status: 200 });
    if (url.endsWith('/api/gflow/status')) {
      if (status instanceof Error) throw status;
      return status;
    }
    if (url.endsWith('/api/external-mcp/mcp')) {
      return new Response('{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"openchatcut"}}}', { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    await runDesktopSmokeProbe('http://smoke.test', smokeWindow(), false);
    return calls;
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.OPENCHATCUT_MCP_TOKEN;
    else process.env.OPENCHATCUT_MCP_TOKEN = originalToken;
  }
}

// 404/missing status endpoint: skipped as degraded, MCP check still runs.
{
  const calls = await runSmoke(new Response('{"error":"not found"}', { status: 404 }));
  assert.deepEqual(calls, [
    'http://smoke.test/api/keys',
    'http://smoke.test/api/gflow/status',
    'http://smoke.test/api/external-mcp/mcp',
  ], 'a 404 gflow status is non-fatal and the MCP check still runs');
}

// 200 installed:false (missing gflow on a real machine) passes.
{
  const calls = await runSmoke(new Response(JSON.stringify({
    installed: false, supported: false, path: null, version: null, configured: false, ready: false,
  }), { status: 200 }));
  assert.ok(calls.includes('http://smoke.test/api/external-mcp/mcp'));
}

// Only a 200 malformed payload (or a connection failure) may fail the check.
await assert.rejects(
  runSmoke(new Response('{"installed":"yes"}', { status: 200 })),
  /invalid payload/,
);
await assert.rejects(
  runSmoke(new TypeError('fetch failed')),
  /fetch failed/,
);

console.log('gflowSmokeProbe.verify: 404/installed-false/malformed/connection passed');
