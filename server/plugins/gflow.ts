// GET /api/gflow/status and POST /api/gflow/credits/refresh.
//
// gflow is a local CLI (Google Flow), not an HTTP provider. Status resolves the
// saved/discovered executable, reads the active model catalog and the Flow
// balance through read-only CLI commands, and fails closed: a missing or
// unsupported binary leaves gflow disabled without affecting other vendors.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { getKey } from '../keystore.ts';
import { inspectGflowInstallation } from '../gflow/installation.ts';
import { createGflowProcessRunner } from '../gflow/runner.ts';
import { readGflowCredits, type GflowCredits } from '../gflow/credits.ts';
import {
  parseGflowModels,
  type GflowImageModel,
  type GflowModels,
  type GflowVideoModel,
} from '../gflow/models.ts';
import type { GflowInstallationInfo, GflowProcessRunner } from '../gflow/types.ts';

const MODELS_TIMEOUT_MS = 30_000;
const CREDITS_TIMEOUT_MS = 20_000;
const UNAVAILABLE_CREDITS: GflowCredits = { available: false, balance: null, reason: 'unavailable' };

export interface GflowStatusModels {
  readonly image: {
    readonly models: readonly GflowImageModel[];
    readonly aspects: readonly string[];
    readonly defaultModel: GflowImageModel | null;
  };
  readonly video: {
    readonly models: readonly GflowVideoModel[];
    readonly aspects: readonly string[];
    readonly tiers: readonly string[];
    readonly defaultModel: GflowVideoModel | null;
  };
}

/** Wire shape consumed by the Settings page; optional fields stay absent when unknown. */
export interface GflowStatusPayload {
  readonly installed: boolean;
  readonly supported: boolean;
  readonly path: string | null;
  readonly version: string | null;
  readonly configured: boolean;
  readonly ready: boolean;
  readonly error?: string;
  readonly models?: GflowStatusModels;
  readonly credits?: GflowCredits;
}

export interface GflowStatusRuntime {
  readonly info: GflowInstallationInfo;
  readonly runner: GflowProcessRunner | null;
}

export interface GflowStatusDependencies {
  readonly inspect: () => Promise<GflowInstallationInfo>;
  readonly createRunner: (executable: string) => GflowProcessRunner;
  readonly now: () => Date;
}

export interface GflowStatusService {
  status(): Promise<GflowStatusPayload>;
  refreshCredits(): Promise<GflowCredits>;
}

function activeCatalog(models: GflowModels): GflowStatusModels {
  return {
    image: {
      models: models.image.models,
      aspects: models.image.aspects,
      defaultModel: models.image.defaultModel,
    },
    video: {
      models: models.video.models,
      aspects: models.video.aspects,
      tiers: models.video.tiers,
      defaultModel: models.video.defaultModel,
    },
  };
}

function installationPayload(info: GflowInstallationInfo): GflowStatusPayload {
  const base = {
    installed: info.installed,
    supported: info.supported,
    path: info.path,
    version: info.version,
    // Installation-level readiness: an executable resolved and reported a version.
    configured: info.installed && info.supported,
    ready: false as const,
    ...(info.error ? { error: info.error } : {}),
  };
  return base;
}

function failureReason(credits: GflowCredits): string {
  if (credits.available) return '';
  return credits.reason === 'reauth'
    ? 'Flow session requires re-authentication.'
    : 'Flow credits are unavailable.';
}

/**
 * Coalescing is per in-flight operation, not a cache: concurrent status and
 * refresh requests share exactly one CLI read, and the next request re-reads.
 */
export function createGflowStatusService(deps: GflowStatusDependencies): GflowStatusService {
  let inspectInFlight: Promise<GflowStatusRuntime> | null = null;
  let modelsInFlight: Promise<GflowModels> | null = null;
  let creditsInFlight: Promise<GflowCredits> | null = null;

  function settle<T>(promise: Promise<T>, clear: () => void): Promise<T> {
    promise.then(clear, clear);
    return promise;
  }

  function runtime(): Promise<GflowStatusRuntime> {
    if (inspectInFlight) return inspectInFlight;
    const started = (async () => {
      const info = await deps.inspect();
      return {
        info,
        runner: info.installed && info.supported && info.path
          ? deps.createRunner(info.path)
          : null,
      };
    })();
    inspectInFlight = settle(started, () => {
      if (inspectInFlight === started) inspectInFlight = null;
    });
    return started;
  }

  function readModels(rt: GflowStatusRuntime): Promise<GflowModels> {
    if (modelsInFlight) return modelsInFlight;
    const runner = rt.runner;
    const started = (async () => {
      if (!runner) throw new Error('gflow CLI is unavailable');
      const result = await runner.run(['models', '--json'], { timeoutMs: MODELS_TIMEOUT_MS });
      if (result.code !== 0) throw new Error('gflow model catalog is unavailable');
      const parsed = parseGflowModels(result.stdout, deps.now());
      if (!parsed.ok) throw new Error(`gflow model catalog ${parsed.error}`);
      return parsed.value;
    })();
    modelsInFlight = settle(started, () => {
      if (modelsInFlight === started) modelsInFlight = null;
    });
    return started;
  }

  function readCredits(rt: GflowStatusRuntime): Promise<GflowCredits> {
    if (creditsInFlight) return creditsInFlight;
    const runner = rt.runner;
    const started = (async () => {
      if (!runner) return UNAVAILABLE_CREDITS;
      return readGflowCredits(await runner.run(['credits', 'user', '--json'], {
        timeoutMs: CREDITS_TIMEOUT_MS,
      }));
    })().catch((): GflowCredits => UNAVAILABLE_CREDITS);
    creditsInFlight = settle(started, () => {
      if (creditsInFlight === started) creditsInFlight = null;
    });
    return started;
  }

  return {
    async status(): Promise<GflowStatusPayload> {
      let rt: GflowStatusRuntime;
      try {
        rt = await runtime();
      } catch (error) {
        return {
          installed: false, supported: false, path: null, version: null,
          configured: false, ready: false,
          error: error instanceof Error ? error.message : 'gflow status is unavailable.',
        };
      }
      const payload = installationPayload(rt.info);
      if (!payload.supported) return payload;

      const [models, credits] = await Promise.all([
        readModels(rt).then((value) => ({ value, error: '' })).catch((error: unknown) => ({
          value: null,
          error: error instanceof Error ? error.message : 'gflow model catalog is unavailable.',
        })),
        readCredits(rt),
      ]);
      const errors = [
        models.error,
        credits.available ? '' : failureReason(credits),
      ].filter(Boolean);
      return {
        ...payload,
        ready: Boolean(models.value) && credits.available,
        ...(models.value ? { models: activeCatalog(models.value) } : {}),
        credits,
        ...(errors.length ? { error: errors.join(' ') } : {}),
      };
    },

    async refreshCredits(): Promise<GflowCredits> {
      try {
        return await readCredits(await runtime());
      } catch {
        return UNAVAILABLE_CREDITS;
      }
    },
  };
}

/** Saved keystore values only; ambient process env must not redirect the spawn. */
function gflowEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GFLOW_BIN_PATH;
  delete env.GFLOW_HOME_DIR;
  const home = getKey('GFLOW_HOME_DIR').trim();
  if (home) env.GFLOW_HOME_DIR = home;
  const profile = getKey('GFLOW_PROFILE').trim();
  if (profile) env.GFLOW_PROFILE = profile;
  return env;
}

export function defaultGflowStatusDependencies(): GflowStatusDependencies {
  return {
    inspect: () => inspectGflowInstallation(
      getKey('GFLOW_BIN_PATH').trim() || undefined,
      gflowEnv(),
    ),
    createRunner: (executable) => createGflowProcessRunner(executable, { env: gflowEnv() }),
    now: () => new Date(),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

type Route = 'status' | 'credits/refresh';
function routeOf(url: URL): Route | null {
  const path = url.pathname;
  if (path === '/status' || path === '/api/gflow/status') return 'status';
  if (path === '/credits/refresh' || path === '/api/gflow/credits/refresh') return 'credits/refresh';
  return null;
}

/** Exported for the zero-network suite; the Vite plugin mounts it under /api/gflow. */
export function createGflowStatusHandler(service: GflowStatusService) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = routeOf(url);
    if (!route) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    if (route === 'status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      try {
        sendJson(res, 200, await service.status());
      } catch {
        sendJson(res, 200, {
          installed: false, supported: false, path: null, version: null,
          configured: false, ready: false, error: 'gflow status is unavailable.',
        });
      }
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    req.resume(); // refresh carries no body; drain anything the client sent.
    sendJson(res, 200, await service.refreshCredits());
  };
}

export interface GflowPluginOptions {
  readonly service?: GflowStatusService;
}

export function gflowPlugin(options: GflowPluginOptions = {}): Plugin {
  const service = options.service ?? createGflowStatusService(defaultGflowStatusDependencies());
  return {
    name: 'openchatcut-gflow',
    configureServer(server) {
      server.middlewares.use('/api/gflow', (req, res) => {
        void createGflowStatusHandler(service)(req, res).catch(() => {
          sendJson(res, 200, {
            installed: false, supported: false, path: null, version: null,
            configured: false, ready: false, error: 'gflow status is unavailable.',
          });
        });
      });
    },
  };
}
