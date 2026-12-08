// Status/credits cases for server/plugins/gflow.ts. Imported by
// gflow-plugin.verify.ts, which is the command users run.
import assert from 'node:assert/strict';
import { createGflowStatusHandler } from './gflow.ts';
import { MODELS, call, runnerHarness, statusService } from './gflow-plugin-test-helpers.ts';
import type { GflowCliResult } from '../gflow/types.ts';

// ── Status: active models + balance, installed/supported/configured/ready ──
{
  const { service, harness } = statusService();
  const status = await service.status();
  assert.equal(status.installed, true);
  assert.equal(status.supported, true);
  assert.equal(status.path, 'C:\\Tools\\gflow.exe');
  assert.equal(status.version, '0.115.0');
  assert.equal(status.configured, true);
  assert.equal(status.ready, true);
  assert.equal(status.error, undefined);
  assert.deepEqual(status.credits, { available: true, balance: 100, asOf: '2026-12-08T08:00:00Z' });
  assert.deepEqual(status.models?.image.models.map((model) => model.alias), ['nano2', 'nano-pro']);
  assert.deepEqual(status.models?.image.aspects, ['9:16', '16:9', '1:1', '4:3', '3:4']);
  assert.deepEqual(status.models?.video.models.map((model) => model.alias), ['omni-1.2-flash', 'veo-lite']);
  assert.ok(!status.models?.video.models.some((model) => model.aliases.includes('omni-flash')),
    'models retired on 2026-12-07 are filtered out');
  assert.equal(status.models?.video.models[0]?.maxDuration, 15);
  assert.deepEqual(status.models?.video.tiers, ['flash', 'lite']);
  assert.equal(status.models?.video.defaultModel?.alias, 'omni-1.2-flash');
  assert.deepEqual(harness.calls.map((call) => call[0]).sort(), ['credits', 'models']);
}

// ── Coalescing: concurrent refreshes share exactly one CLI credits read ──
{
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const harness = runnerHarness({ gate: release.promise, onCredits: () => started.resolve() });
  const { service } = statusService({ createRunner: () => harness.runner });
  const first = service.refreshCredits();
  const second = service.refreshCredits();
  await started.promise;
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { available: true, balance: 100, asOf: '2026-12-08T08:00:00Z' });
  assert.deepEqual(b, a);
  assert.equal(harness.creditsCalls(), 1, 'concurrent refreshes coalesce into one CLI read');
  const third = await service.refreshCredits();
  assert.equal(third.available, true);
  assert.equal(harness.creditsCalls(), 2, 'a later refresh reads again (no stale cache)');
}

// ── Coalescing across status + refresh ──
{
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const harness = runnerHarness({ gate: release.promise, onCredits: () => started.resolve() });
  const { service } = statusService({ createRunner: () => harness.runner });
  const statusPromise = service.status();
  const refreshPromise = service.refreshCredits();
  await started.promise;
  release.resolve();
  const [status, refresh] = await Promise.all([statusPromise, refreshPromise]);
  assert.equal(status.ready, true);
  assert.equal(refresh.available, true);
  assert.equal(harness.creditsCalls(), 1, 'status and refresh overlap on one credits read');
}

// ── Fail closed: missing / unsupported / reauth / unreadable catalog ──
{
  let runners = 0;
  const { service } = statusService({
    inspect: async () => ({
      installed: false, supported: false, path: null, version: null, error: 'gflow CLI is not installed.',
    }),
    createRunner: () => { runners += 1; throw new Error('must not spawn without a binary'); },
  });
  const status = await service.status();
  assert.deepEqual({
    installed: status.installed, supported: status.supported, path: status.path, version: status.version,
    configured: status.configured, ready: status.ready,
  }, { installed: false, supported: false, path: null, version: null, configured: false, ready: false });
  assert.match(status.error ?? '', /not installed/);
  assert.equal(status.models, undefined);
  assert.equal(status.credits, undefined);
  assert.deepEqual(await service.refreshCredits(), { available: false, balance: null, reason: 'unavailable' });
  assert.equal(runners, 0, 'missing gflow never creates a runner');

  const unsupported = await statusService({
    inspect: async () => ({
      installed: true, supported: false, path: 'C:\\Tools\\gflow.exe', version: null,
      error: 'gflow --version did not report a semantic version.',
    }),
  }).service.status();
  assert.equal(unsupported.configured, false);
  assert.equal(unsupported.ready, false);
  assert.equal(unsupported.models, undefined);
}
{
  const reauth: GflowCliResult = {
    code: 11,
    stdout: JSON.stringify({
      status: 'fail',
      error: { title: 'Session expired', type: 'about:blank', charged: 'no', next_action: 'reauth' },
    }),
    stderr: '',
  };
  const harness = runnerHarness({ credits: reauth });
  const { service } = statusService({ createRunner: () => harness.runner });
  const status = await service.status();
  assert.equal(status.installed, true);
  assert.equal(status.supported, true);
  assert.equal(status.configured, true);
  assert.equal(status.ready, false);
  assert.deepEqual(status.credits, { available: false, balance: null, reason: 'reauth' });
  assert.match(status.error ?? '', /re-authentication/);
}
{
  const harness = runnerHarness({ models: { code: 0, stdout: 'not json', stderr: '' } });
  const { service } = statusService({ createRunner: () => harness.runner });
  const status = await service.status();
  assert.equal(status.ready, false);
  assert.equal(status.models, undefined);
  assert.deepEqual(status.credits, { available: true, balance: 100, asOf: '2026-12-08T08:00:00Z' });
  assert.match(status.error ?? '', /model catalog/);
}
{
  // A non-zero exit is not a catalog even if a partial object parsed.
  const harness = runnerHarness({ models: { code: 1, stdout: JSON.stringify(MODELS), stderr: '' } });
  const { service } = statusService({ createRunner: () => harness.runner });
  const status = await service.status();
  assert.equal(status.ready, false);
  assert.equal(status.models, undefined);
  assert.match(status.error ?? '', /model catalog/);
}

// ── HTTP status/refresh handlers + coalesced concurrent POSTs ──
{
  const { service } = statusService();
  const handler = createGflowStatusHandler(service);
  const statusResponse = await call(handler, 'GET', '/status');
  assert.equal(statusResponse.statusCode, 200);
  assert.equal(statusResponse.headers.get('cache-control'), 'no-store');
  assert.equal(statusResponse.json().ready, true);
  const fullPath = await call(handler, 'GET', '/api/gflow/status');
  assert.equal(fullPath.statusCode, 200);
  const refreshResponse = await call(handler, 'POST', '/api/gflow/credits/refresh');
  assert.equal(refreshResponse.statusCode, 200);
  assert.equal(refreshResponse.json().balance, 100);
  const wrongMethod = await call(handler, 'GET', '/credits/refresh');
  assert.equal(wrongMethod.statusCode, 405);
  assert.equal((await call(handler, 'GET', '/unknown')).statusCode, 404);
}
{
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const harness = runnerHarness({ gate: release.promise, onCredits: () => started.resolve() });
  const { service } = statusService({ createRunner: () => harness.runner });
  const handler = createGflowStatusHandler(service);
  const first = call(handler, 'POST', '/credits/refresh');
  const second = call(handler, 'POST', '/credits/refresh');
  await started.promise;
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
  assert.equal(harness.creditsCalls(), 1, 'concurrent HTTP refreshes share one CLI read');
}

console.log('gflowStatus.verify: status/models/credits/coalescing/fail-closed passed');
