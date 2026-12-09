// Preparation for runtime in packaged state: Resources is a read-only area, and the two things needed for rendering must be pointed to available locations —
// ① remotion serve bundle:uploads symlink to be written into the bundle directory → copy to according to version
// userData (first startup, the old version directory will be cleared easily);
// ② chrome-headless-shell: distributed with the package, find the executable file path to render.mjs.
// Both are passed through environment variables (CC_REMOTION_BUNDLE / CC_BROWSER_EXECUTABLE), dev does not set the old behavior.
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureRemotionBinaries } from './remotion-binaries.ts';

export const RUNTIME_READY_MARKER = '.openchatcut-runtime-ready';

/** Find the chrome-headless-shell executable file in the distribution directory (the level varies with the platform, small-scale recursion). */
export function findBundledBrowser(root: string, depth = 4): string | null {
  if (depth < 0 || !existsSync(root)) return null;
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    const st = statSync(p);
    if (st.isFile() && (name === 'chrome-headless-shell' || name === 'chrome-headless-shell.exe')) return p;
    if (st.isDirectory()) {
      const hit = findBundledBrowser(p, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

export interface PackagedPaths {
  resourcesPath: string;
  userDataPath: string;
  version: string;
}

/**
 * Copy into a staged sibling, mark it complete, then swap. A kill mid-copy
 * leaves the old directory (or nothing) and a stale .tmp that the next run
 * removes; index.html alone is no longer trusted as "done".
 */
async function replaceBundleAtomically(src: string, dst: string): Promise<void> {
  const staging = `${dst}.tmp-${process.pid}-${Date.now()}`;
  await rm(staging, { recursive: true, force: true });
  await cp(src, staging, { recursive: true });
  writeFileSync(join(staging, RUNTIME_READY_MARKER), `${Date.now()}\n`);
  await rm(dst, { recursive: true, force: true });
  await rename(staging, dst);
}

/** Firstly copy the serve bundle into userData (with version number, clean up old versions), and return the writable bundle path. */
export async function ensureWritableBundle({ resourcesPath, userDataPath, version }: PackagedPaths): Promise<string> {
  const src = join(resourcesPath, 'remotion-bundle');
  const dst = join(userDataPath, `remotion-bundle-${version}`);
  await mkdir(userDataPath, { recursive: true });
  for (const name of readdirSync(userDataPath)) {
    if (name.startsWith('remotion-bundle-') && name !== `remotion-bundle-${version}`) {
      await rm(join(userDataPath, name), { recursive: true, force: true });
    }
  }
  const complete = existsSync(join(dst, 'index.html')) && existsSync(join(dst, RUNTIME_READY_MARKER));
  if (!complete) await replaceBundleAtomically(src, dst);
  return dst;
}

/** Configure packaged render assets before the first rendering request. */
export async function preparePackagedRuntime(paths: PackagedPaths): Promise<void> {
  process.env.CC_REMOTION_BUNDLE = await ensureWritableBundle(paths);
  const browser = findBundledBrowser(join(paths.resourcesPath, 'chrome-headless-shell'));
  if (browser) process.env.CC_BROWSER_EXECUTABLE = browser;
  if (!process.env.CC_REMOTION_BINARIES_DIR) {
    // Real, writable copies of the compositor: the archive cannot be chmod'ed or spawned.
    const binaries = await ensureRemotionBinaries({
      userDataPath: paths.userDataPath,
      version: paths.version,
    });
    process.env.CC_REMOTION_BINARIES_DIR = binaries.stock;
    process.env.CC_REMOTION_HARDWARE_BINARIES_DIR = binaries.hardware;
  }
}

export interface PackagedRuntimeCoordinator {
  configure(paths: PackagedPaths): void;
  ensureReady(): Promise<void>;
  started(): boolean;
}

/** One readiness promise per process: every render consumer awaits the same copy. */
export function createPackagedRuntimeCoordinator(
  prepare: (paths: PackagedPaths) => Promise<void> = preparePackagedRuntime,
): PackagedRuntimeCoordinator {
  let paths: PackagedPaths | null = null;
  let pending: Promise<void> | null = null;
  return {
    configure(next) {
      paths = next;
    },
    ensureReady() {
      if (pending) return pending;
      if (!paths) return Promise.reject(new Error('Packaged runtime paths are not configured.'));
      const promise = prepare(paths).catch((error: unknown) => {
        pending = null;
        throw error;
      });
      pending = promise;
      return promise;
    },
    started() {
      return pending !== null;
    },
  };
}

const packagedRuntime = createPackagedRuntimeCoordinator();

export function configurePackagedRuntime(paths: PackagedPaths): void {
  packagedRuntime.configure(paths);
}

export function ensurePackagedRuntimeReady(): Promise<void> {
  return packagedRuntime.ensureReady();
}

export function packagedRuntimeStarted(): boolean {
  return packagedRuntime.started();
}
