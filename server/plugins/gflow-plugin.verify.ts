// Aggregator: npx tsx server/plugins/gflow-plugin.verify.ts runs all three
// zero-network suites (status/credits, enhance, desktop smoke) plus the mount
// checks. Helpers stay in sibling test modules so no file exceeds 500 lines.
import assert from 'node:assert/strict';
import './gflow-status-tests.ts';
import './gflow-enhance-tests.ts';
import './gflow-smoke-tests.ts';
import { gflowPlugin } from './gflow.ts';
import { createGflowEnhanceService, gflowEnhancePlugin } from './gflow-enhance.ts';
import { statusService } from './gflow-plugin-test-helpers.ts';

// ── Vite plugin mount points ──
{
  const mounts: Array<{ path: string; handler: unknown }> = [];
  const fakeServer = {
    middlewares: {
      use(path: string, handler: unknown) { mounts.push({ path, handler }); },
    },
  };
  const statusPlugin = gflowPlugin({ service: statusService().service });
  (statusPlugin.configureServer as unknown as (server: unknown) => void)(fakeServer);
  const enhancePlugin = gflowEnhancePlugin({
    service: createGflowEnhanceService({ getKey: () => '', generate: async () => ({ text: '' }) }),
  });
  (enhancePlugin.configureServer as unknown as (server: unknown) => void)(fakeServer);
  assert.deepEqual(mounts.map((mount) => mount.path), ['/api/gflow', '/generate/gflow']);
}

console.log('gflowPlugin.verify: status/models/credits/coalescing/enhance/framing-only/smoke passed (0 Flow credits, 0 LLM calls)');
