export interface PiomoAgentStatus {
  readonly installed: boolean;
  readonly version: string | null;
  readonly path: string | null;
  readonly error?: string;
}

export interface PiomoAgentModel {
  readonly id: string;
  readonly label: string;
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
  /** Declared to this turn's own MCP server so begin_edit_session keeps the composer's auto-apply state. */
  readonly approvalMode?: 'manual' | 'auto';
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
