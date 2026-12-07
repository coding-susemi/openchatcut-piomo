export interface PiomoAgentStatus {
  readonly installed: boolean;
  readonly version: string | null;
  readonly path: string | null;
  readonly error?: string;
}

export const PIOMO_REASONING_EFFORTS = [
  'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
] as const;

export type PiomoReasoningEffort = (typeof PIOMO_REASONING_EFFORTS)[number];

export function isPiomoReasoningEffort(value: unknown): value is PiomoReasoningEffort {
  return typeof value === 'string'
    && (PIOMO_REASONING_EFFORTS as readonly string[]).includes(value);
}

/**
 * Subscription providers the owner actually uses. They are the only providers
 * shown by default; the full 57-provider list is one explicit opt-in away.
 * `antigravity-ocx` reports models under the `google-antigravity/` id prefix.
 */
export const PIOMO_SUBSCRIPTION_PROVIDERS = [
  'opencode-go',
  'chatgpt-subscription',
  'antigravity-ocx',
  'google-antigravity',
] as const;

export function isPiomoSubscriptionProvider(provider: string): boolean {
  return (PIOMO_SUBSCRIPTION_PROVIDERS as readonly string[]).includes(provider);
}

const PROVIDER_LABELS: Record<string, string> = {
  'opencode-go': 'OpenCode Go',
  'chatgpt-subscription': 'ChatGPT · Codex',
  'antigravity-ocx': 'Google Antigravity',
  'google-antigravity': 'Google Antigravity',
  opencode: 'OpenCode',
  'anthropic-subscription': 'Anthropic',
  ollama: 'Ollama',
};

export function piomoProviderLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

export interface PiomoAgentModel {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly model: string;
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens: number | null;
  readonly supportsThinking: boolean;
  readonly supportsImages: boolean;
  /** Credentials for this provider exist in PIOMO's auth store. Never a secret. */
  readonly authenticated: boolean;
  readonly subscription: boolean;
  readonly isDefault: boolean;
}

export interface PiomoAgentModelsResponse {
  readonly models: readonly PiomoAgentModel[];
  readonly error?: string;
}

export interface PiomoTurnRequest {
  readonly requestId: string;
  readonly system: string;
  readonly prompt: string;
  readonly projectId: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly reasoningEffort?: PiomoReasoningEffort;
  /** Declared to this turn's own MCP server so begin_edit_session keeps the composer's auto-apply state. */
  readonly approvalMode?: 'manual' | 'auto';
}

export function piomoProviderOrder(models: readonly PiomoAgentModel[]): string[] {
  const providers = new Map<string, { provider: string; subscription: boolean; authenticated: boolean }>();
  for (const model of models) {
    const current = providers.get(model.provider);
    if (current) {
      current.authenticated ||= model.authenticated;
      continue;
    }
    providers.set(model.provider, {
      provider: model.provider,
      subscription: model.subscription,
      authenticated: model.authenticated,
    });
  }
  const subscriptionRank = (provider: string): number => {
    const index = (PIOMO_SUBSCRIPTION_PROVIDERS as readonly string[]).indexOf(provider);
    return index < 0 ? Number.POSITIVE_INFINITY : index;
  };
  return [...providers.values()]
    .sort((first, second) => {
      if (first.subscription !== second.subscription) return first.subscription ? -1 : 1;
      if (first.subscription && second.subscription) {
        const rank = subscriptionRank(first.provider) - subscriptionRank(second.provider);
        if (rank !== 0) return rank;
      }
      if (first.authenticated !== second.authenticated) return first.authenticated ? -1 : 1;
      return first.provider.localeCompare(second.provider);
    })
    .map((entry) => entry.provider);
}

export function piomoVisibleProviders(
  models: readonly PiomoAgentModel[],
  showAll: boolean,
  keepProvider?: string,
): string[] {
  const ordered = piomoProviderOrder(models);
  if (showAll) return ordered;
  const visible = ordered.filter((provider) => isPiomoSubscriptionProvider(provider));
  if (keepProvider && ordered.includes(keepProvider) && !visible.includes(keepProvider)) {
    visible.push(keepProvider);
  }
  return visible;
}

export function piomoModelsForProvider(
  models: readonly PiomoAgentModel[],
  provider: string,
): readonly PiomoAgentModel[] {
  return models
    .filter((model) => model.provider === provider)
    .sort((first, second) => (
      Number(second.isDefault) - Number(first.isDefault)
      || first.model.localeCompare(second.model)
    ));
}

export function piomoDefaultModelId(models: readonly PiomoAgentModel[]): string {
  const preferred = [
    'opencode-go/deepseek-v4.1-flash',
    'chatgpt-subscription/gpt-5.5',
    'antigravity-ocx/google-antigravity/claude-opus-5-5',
  ];
  for (const id of preferred) {
    if (models.some((model) => model.id === id)) return id;
  }
  for (const provider of PIOMO_SUBSCRIPTION_PROVIDERS) {
    const match = models.find((model) => model.provider === provider);
    if (match) return match.id;
  }
  return models.find((model) => model.authenticated)?.id ?? models[0]?.id ?? '';
}

export function piomoProviderForModelId(models: readonly PiomoAgentModel[], id: string): string {
  return models.find((model) => model.id === id)?.provider
    ?? (id.includes('/') ? id.slice(0, id.indexOf('/')) : '');
}

/**
 * PIOMO (omo/senpi CLI) calls OpenChatCut's MCP server directly, exactly like
 * the Claude Code backend. These events only feed the chat UI; OpenChatCut
 * never executes or settles the tool calls itself.
 */
export type PiomoTurnStreamEvent =
  | { readonly type: 'session'; readonly sessionId: string }
  | { readonly type: 'text-delta'; readonly delta: string; readonly startsMessage?: true }
  | { readonly type: 'thinking-delta'; readonly delta: string; readonly startsMessage?: true }
  | { readonly type: 'tool-start'; readonly callId: string; readonly name: string; readonly args: unknown }
  | {
      readonly type: 'tool-end';
      readonly callId: string;
      readonly name: string;
      readonly args: unknown;
      readonly result: unknown;
      readonly success: boolean;
    }
  | {
      readonly type: 'context-usage';
      readonly inputTokens: number;
      readonly contextWindowTokens?: number;
      readonly outputTokens?: number;
      readonly cacheReadTokens?: number;
    }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'done' };
