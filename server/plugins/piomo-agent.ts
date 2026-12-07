import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { execFile } from 'node:child_process';
import type { Plugin } from 'vite';
import type {
  PiomoAgentModel,
  PiomoAgentModelsResponse,
  PiomoAgentStatus,
  PiomoTurnRequest,
  PiomoTurnStreamEvent,
} from '../../shared/piomo-agent.ts';
import {
  isPiomoReasoningEffort,
  isPiomoSubscriptionProvider,
  piomoDefaultModelId,
  piomoProviderOrder,
} from '../../shared/piomo-agent.ts';
import { externalMcpToken } from '../editor-auth.ts';
import { getKey } from '../keystore.ts';
import { inspectPiomoInstallation, type PiomoInstallation } from '../piomo/installation.ts';
import { piomoCommand } from '../piomo/command.ts';
import { runPiomoTurn } from '../piomo/turn-runner.ts';
import { readPiomoAuthenticatedProviders } from '../piomo/auth.ts';

const JSON_BODY_LIMIT = 4 * 1024 * 1024;
const MODELS_TIMEOUT_MS = 60_000;
const MODELS_OUTPUT_LIMIT = 4 * 1024 * 1024;
const MODELS_TTL_MS = 10 * 60_000;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    reject(new HttpError(413, 'request body too large'));
    return promise;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const cleanup = () => {
    req.off('data', onData);
    req.off('end', onEnd);
    req.off('error', onError);
    req.off('aborted', onAborted);
  };
  const fail = (error: Error) => { cleanup(); req.resume(); reject(error); };
  const onData = (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      fail(new HttpError(413, 'request body too large'));
      return;
    }
    chunks.push(buffer);
  };
  const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
  const onError = () => fail(new HttpError(400, 'invalid request body'));
  const onAborted = () => fail(new HttpError(400, 'request body aborted'));
  req.on('data', onData);
  req.once('end', onEnd);
  req.once('error', onError);
  req.once('aborted', onAborted);
  return promise;
}

async function readJson(req: IncomingMessage, limit = JSON_BODY_LIMIT): Promise<Record<string, unknown>> {
  const buffer = await readBody(req, limit);
  let value: unknown;
  try {
    value = JSON.parse(buffer.toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'body must be valid JSON');
  }
  const shaped = object(value);
  if (!shaped) throw new HttpError(400, 'body must be a JSON object');
  return shaped;
}

function shortString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || !value || value.length > maxLength) {
    throw new HttpError(400, field + ' is invalid');
  }
  return value;
}

function unavailableMessage(installation: PiomoInstallation): string {
  if (!installation.installed) return 'PIOMO CLI (omo or senpi) is not installed.';
  return installation.error || 'PIOMO CLI is unavailable.';
}

async function piomoStatus(): Promise<PiomoAgentStatus> {
  const installation = await inspectPiomoInstallation(getKey('PIOMO_CLI_PATH'));
  if (!installation.path) return { installed: false, version: null, path: null };
  return {
    installed: true,
    version: installation.version,
    path: installation.path,
    ...(installation.error ? { error: installation.error } : {}),
  };
}

/** Table rows look like: opencode  deepseek-v4-flash  1M  384K  yes  no */
export function parsePiomoModelList(
  output: string,
  authenticatedProviders: ReadonlySet<string> = new Set(),
  savedModel = getKey('PIOMO_MODEL').trim(),
): PiomoAgentModel[] {
  const seen = new Set<string>();
  const models: PiomoAgentModel[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^provider\s+model\s+context/i.test(line) || line.startsWith('-')) continue;
    if (/^(warn|warning|error):/i.test(line)) continue;
    const cells = line.split(/\s{2,}/).map((cell) => cell.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    const [provider, model] = cells;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider)) continue;
    if (!model || /\s/.test(model)) continue;
    const id = provider + '/' + model;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: provider + ' / ' + model,
      provider,
      model,
      contextWindowTokens: tokenCount(cells[2]),
      maxOutputTokens: tokenCount(cells[3]),
      supportsThinking: cells[4] === 'yes',
      supportsImages: cells[5] === 'yes',
      authenticated: authenticatedProviders.has(provider),
      subscription: isPiomoSubscriptionProvider(provider),
      isDefault: false,
    });
  }
  const providerRank = new Map(piomoProviderOrder(models).map((provider, index) => [provider, index]));
  models.sort((first, second) => (
    (providerRank.get(first.provider) ?? Number.MAX_SAFE_INTEGER)
    - (providerRank.get(second.provider) ?? Number.MAX_SAFE_INTEGER)
    || first.model.localeCompare(second.model)
  ));
  const saved = savedModel.trim();
  const defaultId = models.some((model) => model.id === saved) ? saved : piomoDefaultModelId(models);
  return models.map((model) => ({ ...model, isDefault: model.id === defaultId }));
}

function tokenCount(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^(\d+(?:\.\d+)?)([KkMm]?)$/.exec(raw);
  if (!match) return null;
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1;
  const value = Math.round(Number(match[1]) * multiplier);
  return value > 0 ? value : null;
}

interface ModelsCache {
  readonly path: string;
  readonly authKey: string;
  readonly savedModel: string;
  readonly expiresAt: number;
  readonly models: readonly PiomoAgentModel[];
}

let modelsCache: ModelsCache | null = null;

async function piomoModels(): Promise<PiomoAgentModelsResponse> {
  const installation = await inspectPiomoInstallation(getKey('PIOMO_CLI_PATH'));
  if (!installation.path) return { models: [], error: unavailableMessage(installation) };
  const authenticated = await readPiomoAuthenticatedProviders();
  const authKey = [...authenticated].sort().join(',');
  const savedModel = getKey('PIOMO_MODEL').trim();
  if (modelsCache
    && modelsCache.path === installation.path
    && modelsCache.authKey === authKey
    && modelsCache.savedModel === savedModel
    && modelsCache.expiresAt > Date.now()) {
    return { models: modelsCache.models };
  }
  const command = piomoCommand(installation.path, ['--list-models']);
  const { promise, resolve } = Promise.withResolvers<PiomoAgentModelsResponse>();
  execFile(command.executable, command.args, {
    encoding: 'utf8',
    timeout: MODELS_TIMEOUT_MS,
    maxBuffer: MODELS_OUTPUT_LIMIT,
    windowsHide: true,
    windowsVerbatimArguments: command.windowsVerbatimArguments,
    env: process.env,
  }, (error, stdout, stderr) => {
    if (error && !stdout) {
      const detail = (stderr || '').trim().split(/\r?\n/).slice(-3).join(' ');
      resolve({ models: [], error: detail || 'Could not read the PIOMO model list.' });
      return;
    }
    const models = parsePiomoModelList(stdout, authenticated, savedModel);
    if (models.length === 0) {
      resolve({ models: [], error: 'PIOMO returned an empty model list.' });
      return;
    }
    modelsCache = {
      path: installation.path!,
      authKey,
      savedModel,
      expiresAt: Date.now() + MODELS_TTL_MS,
      models,
    };
    resolve({ models });
  });
  return promise;
}

function parsePiomoTurnRequest(body: Record<string, unknown>): PiomoTurnRequest {
  return {
    requestId: shortString(body.requestId, 'requestId', 128),
    system: typeof body.system === 'string' ? body.system.slice(0, 1024 * 1024) : '',
    prompt: shortString(body.prompt, 'prompt', 2 * 1024 * 1024),
    projectId: shortString(body.projectId, 'projectId', 256),
    ...(typeof body.model === 'string' && body.model ? { model: body.model } : {}),
    ...(typeof body.sessionId === 'string' && body.sessionId ? { sessionId: body.sessionId } : {}),
    ...(body.approvalMode === 'auto' || body.approvalMode === 'manual'
      ? { approvalMode: body.approvalMode } : {}),
    ...(isPiomoReasoningEffort(body.reasoningEffort)
      ? { reasoningEffort: body.reasoningEffort } : {}),
  };
}

function ndjsonWriter(res: ServerResponse): (event: PiomoTurnStreamEvent) => void {
  let terminal = false;
  return (event) => {
    if (terminal) return;
    if (event.type === 'done' || event.type === 'error') terminal = true;
    if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
  };
}

function selfMcpUrl(req: IncomingMessage): string {
  const host = req.headers.host;
  if (!host || /[/\\@?#,\s]/.test(host)) throw new HttpError(400, 'invalid host header');
  const protocol = req.socket instanceof TLSSocket ? 'https' : 'http';
  return protocol + '://' + host + '/api/external-mcp/mcp';
}

let boundHttpServer: import('vite').ViteDevServer['httpServer'] = null;

function resolveSelfMcpUrl(): string {
  const address = boundHttpServer?.address();
  if (!address || typeof address === 'string') return 'http://127.0.0.1:5199/api/external-mcp/mcp';
  const isIPv6 = address.family === 'IPv6';
  const host = isIPv6
    ? '[' + (address.address === '::' ? '::1' : address.address) + ']'
    : (address.address === '0.0.0.0' ? '127.0.0.1' : address.address);
  return 'http://' + host + ':' + address.port + '/api/external-mcp/mcp';
}

async function streamTurn(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>): Promise<void> {
  const request = parsePiomoTurnRequest(body);
  const installation = await inspectPiomoInstallation(getKey('PIOMO_CLI_PATH'));
  if (!installation.path || !installation.supported) throw new HttpError(503, unavailableMessage(installation));
  const mcpUrl = selfMcpUrl(req);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const emit = ndjsonWriter(res);
  const controller = new AbortController();
  let finished = false;
  const disconnect = () => { if (!finished) controller.abort(new Error('HTTP client disconnected.')); };
  req.once('aborted', disconnect);
  res.once('close', disconnect);
  if (req.aborted || res.destroyed) disconnect();
  try {
    await runPiomoTurn(installation.path, request, mcpUrl, externalMcpToken(), emit, controller.signal);
  } catch {
    emit({ type: 'error', message: 'PIOMO could not run this turn.' });
    emit({ type: 'done' });
  } finally {
    finished = true;
    req.off('aborted', disconnect);
    res.off('close', disconnect);
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

function routePath(req: IncomingMessage): string {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  return pathname.startsWith('/api/piomo') ? pathname.slice('/api/piomo'.length) || '/' : pathname;
}

async function handlePiomoRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = routePath(req);
  if (path === '/status' && req.method === 'GET') return sendJson(res, 200, await piomoStatus());
  if (path === '/models' && req.method === 'GET') return sendJson(res, 200, await piomoModels());
  if (path === '/turn' && req.method === 'POST') return streamTurn(req, res, await readJson(req));
  const known = ['/status', '/models', '/turn'];
  if (known.includes(path)) throw new HttpError(405, 'method not allowed');
  throw new HttpError(404, 'not found');
}

function handleFailure(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return;
  }
  if (error instanceof HttpError) sendJson(res, error.status, { error: error.message });
  else sendJson(res, 500, { error: 'PIOMO request failed.' });
}

export function piomoAgentPlugin(): Plugin {
  return {
    name: 'openchatcut-piomo-agent',
    configureServer(server) {
      boundHttpServer = server.httpServer ?? null;
      server.middlewares.use('/api/piomo', (req, res) => {
        void handlePiomoRequest(req, res).catch((error) => handleFailure(res, error));
      });
    },
  };
}

/** In-process entry used by the Agent run executor; the CLI still reaches this instance's MCP over loopback. */
export async function runServerPiomoTurn(
  request: PiomoTurnRequest,
  emit: (event: PiomoTurnStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const installation = await inspectPiomoInstallation(getKey('PIOMO_CLI_PATH'));
  if (!installation.path || !installation.supported) throw new HttpError(503, unavailableMessage(installation));
  await runPiomoTurn(installation.path, request, resolveSelfMcpUrl(), externalMcpToken(), emit, signal);
}
