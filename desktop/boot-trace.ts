// Env-gated boot timing for the boot/loading optimization measurements.
// Inert unless CC_BOOT_TRACE=1: the only side effect is console output.
import type { BrowserWindow } from 'electron';

const TRACE_ENABLED = process.env.CC_BOOT_TRACE === '1';

export function bootTraceEnabled(): boolean {
  return TRACE_ENABLED;
}

export function bootTrace(event: string, extra: Record<string, unknown> = {}): void {
  if (!TRACE_ENABLED) return;
  console.log(`BOOT-TRACE ${JSON.stringify({
    event,
    uptimeMs: Math.round(process.uptime() * 1000),
    ...extra,
  })}`);
}

export async function waitForRendererSurface(
  win: BrowserWindow,
  surface: string,
  timeoutMs: number,
): Promise<boolean> {
  if (!TRACE_ENABLED || win.isDestroyed()) return false;
  const script = `(() => new Promise((resolve) => {
    const found = () => document.querySelector('[data-cc-surface="${surface}"]');
    if (found()) return resolve(true);
    const observer = new MutationObserver(() => {
      if (!found()) return;
      observer.disconnect();
      resolve(true);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => { observer.disconnect(); resolve(false); }, ${timeoutMs});
  }))()`;
  try {
    return await win.webContents.executeJavaScript(script) === true;
  } catch {
    return false;
  }
}

// The model-setup card is the visible trace of the /api/keys ->
// applyLiveModels path settling: it only mounts once the snapshot loads empty.
const MODEL_SETTLE_SCRIPT = `(() => new Promise((resolve) => {
  const present = () => !!document.querySelector('[data-cc-model-setup]');
  const initial = present();
  const started = performance.now();
  const finish = () => resolve({ initial, state: present(), atMs: Math.round(performance.now() - started) });
  if (initial) return finish();
  const observer = new MutationObserver(() => {
    if (!present()) return;
    observer.disconnect();
    finish();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => { observer.disconnect(); resolve({ initial, state: null, atMs: null }); }, 6000);
}))()`;

const COLLECT_TIMING_SCRIPT = `(() => ({
  marks: performance.getEntriesByType('mark')
    .filter((entry) => entry.name.startsWith('cc:'))
    .map((entry) => ({ name: entry.name.slice(3), atMs: Math.round(entry.startTime) })),
  resources: performance.getEntriesByType('resource')
    .filter((entry) => /(\\/assets\\/[^/]+\\.js$)|(\\/api\\/[^?]+)|(\\/render-still)$/.test(entry.name))
    .map((entry) => ({
      url: entry.name.replace(location.origin, ''),
      startMs: Math.round(entry.startTime),
      durMs: Math.round(entry.duration),
      size: entry.encodedBodySize,
    })),
}))()`;

const CLICK_FIRST_PROJECT_SCRIPT = `(() => {
  const button = document.querySelector('[data-cc-project-thumb]');
  if (!button) return false;
  button.click();
  return true;
})()`;

async function collectRendererTiming(win: BrowserWindow): Promise<unknown> {
  try {
    return await win.webContents.executeJavaScript(COLLECT_TIMING_SCRIPT);
  } catch {
    return null;
  }
}

const POSTER_WAIT_SCRIPT = `(() => new Promise((resolve) => {
  const found = () => performance.getEntriesByType('resource').filter((entry) => /\\/render-still$/.test(entry.name));
  const hit = found();
  if (hit.length) return resolve({ count: hit.length, entries: hit.map((entry) => ({ startMs: Math.round(entry.startTime), durMs: Math.round(entry.duration) })) });
  const started = performance.now();
  const timer = setInterval(() => {
    const entries = found();
    if (entries.length) {
      clearInterval(timer);
      resolve({ count: entries.length, entries: entries.map((entry) => ({ startMs: Math.round(entry.startTime), durMs: Math.round(entry.duration) })) });
    } else if (performance.now() - started > 10000) {
      clearInterval(timer);
      resolve({ count: 0, entries: [] });
    }
  }, 100);
}))()`;

async function waitForPosterRender(win: BrowserWindow): Promise<unknown> {
  try {
    return await win.webContents.executeJavaScript(POSTER_WAIT_SCRIPT);
  } catch {
    return null;
  }
}

export async function runBootTraceScenario(win: BrowserWindow): Promise<void> {
  const dashboard = await waitForRendererSurface(win, 'dashboard', 30_000);
  bootTrace('dashboard-ready', { ok: dashboard });
  if (!dashboard) return;
  const model = await win.webContents.executeJavaScript(MODEL_SETTLE_SCRIPT).catch(() => null);
  bootTrace('model-setup-settled', (model ?? {}) as Record<string, unknown>);
  if (process.env.CC_BOOT_TRACE_SKIP_POSTER_WAIT === '1') {
    bootTrace('poster-render', { skipped: true });
  } else {
    bootTrace('poster-render', (await waitForPosterRender(win) ?? {}) as Record<string, unknown>);
  }
  bootTrace('timing-at-dashboard', (await collectRendererTiming(win) ?? {}) as Record<string, unknown>);
  const clicked = await win.webContents.executeJavaScript(CLICK_FIRST_PROJECT_SCRIPT).catch(() => false);
  bootTrace('editor-click', { clicked: clicked === true });
  const editor = await waitForRendererSurface(win, 'editor', 60_000);
  bootTrace('editor-ready', { ok: editor });
  bootTrace('timing-at-editor', (await collectRendererTiming(win) ?? {}) as Record<string, unknown>);
}
