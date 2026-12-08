// Provider probe definitions, split out of key-probes.ts to stay under the
// 500-line source ceiling. Each entry is the lightest real authentication
// request (read-only endpoint or near-zero cost call) for one provider page.
import { proxyDispatcher } from './outbound-proxy.ts';
import { xaiOauthAccessToken } from './xai-oauth-session.ts';
import {
  AI_SDK_BASE_URL_FORMAT,
  resolveLlmBaseUrl,
} from './llm-config.ts';
import {
  isLocalLlmProvider,
  llmProviderConfigNames,
  protocolForProvider,
  type LlmProvider,
} from '../shared/llm-providers.ts';
import { versionedApiBaseUrl } from './plugins/media-provider-config.ts';
import {
  minimaxPostCheck,
  parseModelCatalog,
  parseOpperChatModelCatalog,
  parseTextModelCatalog,
  sanitizeProbeText,
  type ProbeResult,
} from './key-probe-result.ts';
import { PROBE_TIMEOUT_MS } from './key-probe-local.ts';
import { inspectGflowInstallation } from './gflow/installation.ts';
import type { GflowInstallationInfo } from './gflow/types.ts';
import { getKey, GFLOW_CONFIG_NAMES, type KeyName } from './keystore.ts';

// Proxy-aware fetch: attaches the configured outbound proxy (keystore
// PROXY_URL or HTTPS_PROXY/HTTP_PROXY env) via undici dispatcher.
type FetchInit = Parameters<typeof fetch>[1] & { dispatcher?: unknown };

// Probes send REAL stored credentials to a user/agent-settable base URL.
// Loopback and private hosts stay allowed (local models and LAN gateways are
// legitimate), but cloud metadata / link-local targets and credential-bearing
// or non-http(s) URLs never are — those only appear in SSRF exfil attempts.
export function probeUrlError(url: RequestInfo | URL): string | null {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    return '探测地址不是合法 URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `探测地址协议不支持:${parsed.protocol}`;
  }
  if (parsed.username || parsed.password) return '探测地址不允许携带内嵌凭据';
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host) || host.startsWith('fe80:')
    || host === 'metadata.google.internal') {
    return '探测地址指向云元数据/链路本地网段,已拒绝';
  }
  return null;
}

export const fetchWithProxy = (url: RequestInfo | URL, init?: FetchInit): Promise<Response> => {
  const unsafe = probeUrlError(url);
  if (unsafe) return Promise.reject(new Error(unsafe));
  return fetch(url, { ...init, dispatcher: proxyDispatcher() } as RequestInit);
};


export type Get = (name: KeyName) => string;

export interface ProbeDef {
  /** Starting test threshold: OR of AND-groups (every name in one inner list must be present) */
  readonly needs: readonly (readonly KeyName[])[];
  /** Network probes return a Response for the shared classifier. Local probes use `check`. */
  readonly run?: (get: Get) => Promise<Response>;
  /** Local (non-network) probe with its own result copy; receives the raw unsaved overrides. */
  readonly check?: (overrides: Record<string, unknown>) => Promise<ProbeResult>;
  /** 2xx may also be a provider-level failure (MiniMax base_resp); return error text, null = true success */
  readonly postCheck?: (bodyText: string) => string | null;
  /** Custom conclusion when successful (non-network check such as local disk probe); null/default = general "connection successful" */
  readonly okText?: (bodyText: string) => string | null;
  /** Parse a successful model-catalog response. Only LLM provider pages use this. */
  readonly models?: (bodyText: string) => string[];
}

export const t = (): AbortSignal => AbortSignal.timeout(PROBE_TIMEOUT_MS);
export const base = (get: Get, name: KeyName, def: string): string => (get(name) || def).replace(/\/+$/, '');
export const bearer = (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}` });

export function llmProbe(provider: LlmProvider): ProbeDef & { readonly run: (get: Get) => Promise<Response> } {
  const names = llmProviderConfigNames(provider);
  const protocol = protocolForProvider(provider);
  const apiKeyName = names.apiKey as KeyName;
  const baseUrlName = names.baseUrl as KeyName;
  const isLocal = isLocalLlmProvider(provider);
  return {
    needs: isLocal ? [[]] : [[apiKeyName]],
    run: (get) => {
      const key = get(apiKeyName);
      const headers = protocol === 'anthropic'
        ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
        : protocol === 'google'
          ? { 'x-goog-api-key': key }
          : key ? bearer(key) : {};
      const root = resolveLlmBaseUrl(provider, get(baseUrlName), AI_SDK_BASE_URL_FORMAT);
      return fetchWithProxy(`${root}/models`, { signal: t(), headers });
    },
    models: parseModelCatalog,
  };
}

// The four capability pages of MiniMax share one detection: POST /v1/get_voice (free read-only;
// The voice_cloning list is usually empty, minimal response).
export const minimaxProbe: ProbeDef = {
  needs: [['MINIMAX_API_KEY']],
  run: (get) => fetch(`${base(get, 'MINIMAX_BASE_URL', 'https://api.minimaxi.com')}/v1/get_voice`, {
    method: 'POST', signal: t(),
    headers: { 'Content-Type': 'application/json', ...bearer(get('MINIMAX_API_KEY')) },
    body: JSON.stringify({ voice_type: 'voice_cloning' }),
  }),
  postCheck: minimaxPostCheck,
};

export const atlasMusicProbe: ProbeDef = {
  needs: [['ATLASCLOUD_API_KEY']],
  run: async (get) => {
    const root = base(get, 'ATLASCLOUD_API_BASE', 'https://api.atlascloud.ai/api/v1');
    const response = await fetchWithProxy(`${root}/model/prediction/openchatcut-credential-probe`, {
      signal: t(), headers: bearer(get('ATLASCLOUD_API_KEY')),
    });
    if (response.status !== 404) return response;
    const body = await response.text().catch(() => '');
    try {
      const payload = JSON.parse(body) as { code?: number; message?: string };
      if (payload.code === 404 && payload.message === 'not found') {
        return new Response('{"authenticated":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    } catch {
      // Preserve an unrecognized 404 so the common classifier reports a bad Base URL.
    }
    return new Response(body, { status: 404, headers: response.headers });
  },
};

// BytePlus ModelArk: one account/key serves image (Seedream) and video (Seedance) alike —
// both capability pages share this /models detection, same as minimaxProbe above.
export const byteplusProbe: ProbeDef = {
  needs: [['BYTEPLUS_API_KEY']],
  run: (get) => fetch(`${base(get, 'BYTEPLUS_BASE_URL', 'https://ark.ap-southeast.bytepluses.com/api/v3')}/models`, {
    signal: t(), headers: bearer(get('BYTEPLUS_API_KEY')),
  }),
  models: parseModelCatalog,
};

export const openAiMediaProbe: ProbeDef = {
  needs: [['OPENAI_API_KEY']],
  run: (get) => fetch(`${versionedApiBaseUrl(base(get, 'IMAGE_BASE_URL', 'https://api.openai.com'), 'v1')}/models`, {
    signal: t(), headers: bearer(get('OPENAI_API_KEY')),
  }),
};

export const geminiMediaProbe: ProbeDef = {
  needs: [['GEMINI_API_KEY']],
  run: (get) => fetch(`${versionedApiBaseUrl(base(get, 'GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com'), 'v1beta')}/models?pageSize=1`, {
    signal: t(), headers: { 'x-goog-api-key': get('GEMINI_API_KEY') },
  }),
};

export const mistralMediaProbe: ProbeDef = {
  needs: [['LLM_MISTRAL_API_KEY']],
  run: (get) => fetch(`${versionedApiBaseUrl(base(get, 'LLM_MISTRAL_BASE_URL', 'https://api.mistral.ai/v1'), 'v1')}/models`, {
    signal: t(), headers: bearer(get('LLM_MISTRAL_API_KEY')),
  }),
};

export const deepgramProbe: ProbeDef = {
  needs: [['DEEPGRAM_API_KEY']],
  run: (get) => fetch('https://api.deepgram.com/v1/projects', {
    signal: t(), headers: { Authorization: `Token ${get('DEEPGRAM_API_KEY')}` },
  }),
};

export const groqProbe: ProbeDef = {
  needs: [['GROQ_API_KEY']],
  run: (get) => fetch(`${base(get, 'GROQ_BASE_URL', 'https://api.groq.com/openai/v1')}/models`, {
    signal: t(), headers: bearer(get('GROQ_API_KEY')),
  }),
};

/** xAI media pages: one probe for image and video; the subscription session
 * token takes priority over the configured LLM API key. */
export const xaiMediaProbe: ProbeDef = {
  needs: [['LLM_XAI_OAUTH_API_KEY'], ['LLM_XAI_API_KEY']],
  run: (get) => {
    const token = xaiOauthAccessToken() || get('LLM_XAI_API_KEY');
    return fetchWithProxy(`${base(get, 'LLM_XAI_BASE_URL', 'https://api.x.ai/v1')}/models`, {
      signal: t(), headers: token ? bearer(token) : {},
    });
  },
  models: parseModelCatalog,
};

export const elevenLabsProbe: ProbeDef = {
  needs: [['ELEVENLABS_API_KEY']],
  run: (get) => fetch(`${base(get, 'ELEVENLABS_BASE_URL', 'https://api.elevenlabs.io')}/v1/models`, {
    signal: t(), headers: { 'xi-api-key': get('ELEVENLABS_API_KEY') },
  }),
};

export const cartesiaProbe: ProbeDef = {
  needs: [['CARTESIA_API_KEY']],
  run: (get) => fetch('https://api.cartesia.ai/voices?limit=1', {
    signal: t(),
    headers: {
      Authorization: `Bearer ${get('CARTESIA_API_KEY')}`,
      'Cartesia-Version': '2026-03-01',
    },
  }),
};

/** Requesty: the authenticated /models call checks the key, then the model list
 * comes from /models/managed, whose ids match the bundled capability catalog.
 * Falls back to the full /models list if the managed list is unavailable. */
const requestyLlmProbe = llmProbe('requesty');
export const requestyProbe: ProbeDef = {
  ...requestyLlmProbe,
  run: async (get) => {
    const checked = await requestyLlmProbe.run(get);
    if (!checked.ok) return checked;
    const root = resolveLlmBaseUrl('requesty', get('LLM_REQUESTY_BASE_URL'), AI_SDK_BASE_URL_FORMAT);
    const managed = await fetchWithProxy(`${root}/models/managed`, { signal: t() }).catch(() => null);
    return managed?.ok ? managed : checked;
  },
};

export const cheaperInferenceProbe: ProbeDef = {
  ...llmProbe('cheaperinference'),
  models: parseTextModelCatalog,
};

export const opperProbe: ProbeDef = { ...llmProbe('opper'), models: parseOpperChatModelCatalog };

// Read-only account endpoint; a fake key → 401. The same key also serves
// /generate/sound (video-to-SFX), so one probe covers both capability pages.
export const soniloProbe: ProbeDef = { needs: [['SONILO_API_KEY']],
  run: (get) => fetch(`${base(get, 'SONILO_BASE_URL', 'https://api.sonilo.com')}/v1/account/services`,
    { signal: t(), headers: bearer(get('SONILO_API_KEY')) }) };

// gflow is a local CLI, not an HTTP provider: the probe only reads the saved
// keystore and runs the installation module's bounded `--version` check (zero
// Flow credits). Renderer-supplied path/home values are refused before any
// filesystem or process access: a staged path must be saved first.
const GFLOW_PATH_OVERRIDES = ['GFLOW_BIN_PATH', 'GFLOW_HOME_DIR'] as const;
const GFLOW_ENV_NAMES = new Set<string>(GFLOW_CONFIG_NAMES);

type GflowInstallationInspector = (
  configuredPath?: string,
  env?: NodeJS.ProcessEnv,
) => Promise<GflowInstallationInfo>;

/** Child env built only from saved gflow settings; every ambient case variant is removed. */
export function gflowProbeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (GFLOW_ENV_NAMES.has(key.toUpperCase())) delete env[key];
  }
  for (const name of GFLOW_CONFIG_NAMES) {
    const saved = getKey(name).trim();
    if (saved) env[name] = saved;
  }
  return env;
}

export async function runGflowProbe(
  overrides: Record<string, unknown>,
  inspect: GflowInstallationInspector = inspectGflowInstallation,
): Promise<ProbeResult> {
  const unsaved = GFLOW_PATH_OVERRIDES.filter((name) => Object.hasOwn(overrides, name));
  if (unsaved.length > 0) {
    return {
      ok: false,
      message: `${unsaved.join(' / ')} 尚未保存 · 请先保存设置，再测试连接（不会用未保存的路径启动 gflow）`,
    };
  }
  const started = Date.now();
  try {
    const info = await inspect(getKey('GFLOW_BIN_PATH').trim() || undefined, gflowProbeEnv());
    const latencyMs = Date.now() - started;
    if (!info.installed) {
      const detail = sanitizeProbeText(info.error ?? '未找到 gflow.exe');
      return { ok: false, latencyMs, message: `gflow 不可用 · ${detail} · 请安装 gflow 或保存有效的 .exe 路径` };
    }
    if (!info.supported) {
      const detail = sanitizeProbeText(info.error ?? '请升级 gflow CLI');
      return { ok: false, latencyMs, message: `gflow 已安装但版本不可用 · ${detail}` };
    }
    return { ok: true, latencyMs, message: `gflow ${info.version} 可用 · ${info.path} · ${latencyMs}ms` };
  } catch (error) {
    const detail = sanitizeProbeText(error instanceof Error ? error.message : String(error));
    return { ok: false, latencyMs: Date.now() - started, message: `gflow 检测失败 · ${detail}` };
  }
}

export const gflowProbe: ProbeDef = { needs: [[]], check: runGflowProbe };
