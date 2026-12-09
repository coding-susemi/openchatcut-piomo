import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RUNTIME_READY_MARKER,
  createPackagedRuntimeCoordinator,
  ensureWritableBundle,
  type PackagedPaths,
} from './packaged-runtime.ts';
// @ts-expect-error — plain .mjs serve bundle has no .d.ts
import { getServeUrl, setRenderRuntimeReadiness, setUploadsDirProvider } from '../remotion/serve-bundle.mjs';
import { h264RenderOptions, setRenderRuntimeReadiness as setExportReadiness } from '../server/plugins/export-rendering.ts';

const root = await mkdtemp(join(tmpdir(), 'openchatcut-packaged-runtime-'));
try {
  const resources = join(root, 'resources');
  const userData = join(root, 'user-data');
  const src = join(resources, 'remotion-bundle');
  await mkdir(src, { recursive: true });
  await mkdir(userData, { recursive: true });
  await writeFile(join(src, 'index.html'), 'v1');
  await writeFile(join(src, 'bundle.js'), 'console.log(1)');
  const paths: PackagedPaths = { resourcesPath: resources, userDataPath: userData, version: '1.0.0' };

  const dst = await ensureWritableBundle(paths);
  assert.equal(await readFile(join(dst, 'index.html'), 'utf8'), 'v1');
  assert.ok(existsSync(join(dst, RUNTIME_READY_MARKER)), 'the completion marker is written after the copy');

  await rm(join(dst, RUNTIME_READY_MARKER));
  await writeFile(join(src, 'index.html'), 'v2');
  await ensureWritableBundle(paths);
  assert.equal(await readFile(join(dst, 'index.html'), 'utf8'), 'v2',
    'a directory with index.html but no marker is not trusted and is recopied');
  assert.ok(existsSync(join(dst, RUNTIME_READY_MARKER)));

  await mkdir(join(userData, 'remotion-bundle-0.9.0'), { recursive: true });
  await writeFile(join(userData, 'remotion-bundle-0.9.0', 'index.html'), 'old');
  await mkdir(join(userData, 'remotion-bundle-1.0.0.tmp-1-2'), { recursive: true });
  await ensureWritableBundle(paths);
  assert.deepEqual((await readdir(userData)).sort(), ['remotion-bundle-1.0.0'],
    'old versions and stale staging directories are removed');

  let prepareCalls = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const coordinator = createPackagedRuntimeCoordinator(async () => {
    prepareCalls += 1;
    await gate;
  });
  coordinator.configure(paths);
  assert.equal(coordinator.started(), false);
  const waiters = Array.from({ length: 6 }, () => coordinator.ensureReady());
  assert.equal(coordinator.started(), true);
  assert.equal(prepareCalls, 1, 'concurrent demand shares one preparation promise');
  release();
  await Promise.all(waiters);
  assert.equal(prepareCalls, 1);

  let attempts = 0;
  const failing = createPackagedRuntimeCoordinator(async () => {
    attempts += 1;
    throw new Error('copy failed');
  });
  failing.configure(paths);
  await assert.rejects(failing.ensureReady(), /copy failed/);
  await assert.rejects(failing.ensureReady(), /copy failed/);
  assert.equal(attempts, 2, 'a failed preparation is retried, never cached');

  const unconfigured = createPackagedRuntimeCoordinator(async () => undefined);
  await assert.rejects(unconfigured.ensureReady(), /not configured/);

  const served = join(root, 'served-bundle');
  const emptyUploads = join(root, 'empty-uploads');
  await mkdir(join(served, 'media'), { recursive: true });
  await mkdir(emptyUploads, { recursive: true });
  await writeFile(join(served, 'index.html'), 'served');
  setUploadsDirProvider(() => emptyUploads);
  const previousBundle = process.env.CC_REMOTION_BUNDLE;
  process.env.CC_REMOTION_BUNDLE = served;
  let readinessResolved = false;
  let readinessCalls = 0;
  const readiness = new Promise<void>((resolve) => {
    setTimeout(() => {
      readinessResolved = true;
      resolve();
    }, 25);
  });
  setRenderRuntimeReadiness(() => {
    readinessCalls += 1;
    return readiness;
  });
  const first = getServeUrl();
  const second = getServeUrl();
  assert.equal(readinessResolved, false, 'getServeUrl does not memoize before readiness resolves');
  assert.equal(readinessCalls, 2, 'every concurrent render consumer awaits the shared readiness gate');
  const [a, b] = await Promise.all([first, second]);
  assert.equal(readinessResolved, true);
  assert.equal(a, served);
  assert.equal(b, served);

  let exportReadiness = 0;
  setExportReadiness(async () => { exportReadiness += 1; });
  assert.deepEqual(await h264RenderOptions('vp8'), {}, 'non-h264 still awaits readiness before returning');
  assert.equal(exportReadiness, 1);

  setRenderRuntimeReadiness(null);
  setExportReadiness(null);
  if (previousBundle === undefined) delete process.env.CC_REMOTION_BUNDLE;
  else process.env.CC_REMOTION_BUNDLE = previousBundle;
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log('packaged-runtime.verify: atomic bundle swap, single readiness promise, render consumers gated');
