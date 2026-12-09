import type { AgentContext } from './context';
import type { ProjectDoc } from '../editor/types';
import {
  createExternalEditSession, ExternalEditSessionOutcomeError, finishExternalEditSession,
  rebaseExternalEditSession,
  revisionOf, reviewExternalEditSession, type ExternalEditSession,
  type ExternalEditSessionTerminalStatus,
} from './external-edit-session';
import { hydrateStoredExternalBridge } from './external-bridge-hydration';
import {
  EXTERNAL_ACTIVE_STATUSES, externalSessionId, externalSessionInfo,
  findActiveExternalSession, storedExternalSession, throwIfExternalCallCancelled,
} from './external-bridge-session';
import { commitExternalProposal, type ExternalBridgePersistence } from './external-proposal-apply';
import { DEFAULT_EXTERNAL_BRIDGE_PERSISTENCE, EXTERNAL_PROJECT_INDEX_WARNING } from './external-bridge-persistence-defaults';
import { ExternalApprovalGate } from './external-approval-gate';
import { ExternalSessionRunLedger } from './external-run-ledger';
import {
  confirmRealTool as resolveRealToolGuard, pendingGuard as readPendingGuard,
  runRealTool as executeRealTool,
} from './external-bridge-guards';
import { finalizeExternalSessionRun } from './external-run-terminal';
import { validateExternalInvocation } from './external-tool-schemas';
import {
  bridgeBinding, requireEditSession, validateBridgeBinding, validateTerminalReadBinding, type BridgeValidationContext,
} from './external-bridge-validation';
import { executeTool } from './tools';
import { isExternalGlobalReadTool, isExternalRealTool } from './external-tool-policy';
import { isProposalStale } from './proposal';
import type { StoredExternalProposal } from '../persist/externalProposalStore';
import { effectiveToolInvocationArgs } from './execution-policy';
import { executeExternalGlobalReadTool } from './external-global-read';
import { discardOrphanedExternalSessions, executeExternalSessionRecovery } from './external-session-recovery';
import type { ExternalBridgeBinding, ExternalGuardRequest, ExternalProposalSnapshot } from './external-bridge-types';
export type { ExternalBridgeBinding, ExternalGuardRequest, ExternalProposalSnapshot } from './external-bridge-types';

export class ExternalBridgeRuntime {
  private sessions = new Map<string, ExternalEditSession>(); private terminalRevisions = new Map<string, string>();
  private sessionWarnings = new Map<string, string>(); private proposalSessionId: string | null = null;
  private readonly projectId: string; private readonly editorInstanceId: string;
  private readonly getContext: () => AgentContext;
  private readonly publish: (snapshot: ExternalProposalSnapshot) => void;
  private readonly persistence: ExternalBridgePersistence;
  private readonly runs = new Map<string, ExternalSessionRunLedger>();
  private readonly approvalGate = new ExternalApprovalGate();
  onGuardRequest: ((request: ExternalGuardRequest) => void) | null = null;
  constructor(
    projectId: string, editorInstanceId: string, getContext: () => AgentContext,
    publish: (snapshot: ExternalProposalSnapshot) => void,
    persistence: ExternalBridgePersistence = DEFAULT_EXTERNAL_BRIDGE_PERSISTENCE,
  ) {
    this.projectId = projectId; this.editorInstanceId = editorInstanceId;
    this.getContext = getContext; this.publish = publish; this.persistence = persistence;
  }

  binding(): ExternalBridgeBinding {
    return bridgeBinding(this.projectId, this.editorInstanceId, this.getContext);
  }

  async hydrate(pending: StoredExternalProposal | null): Promise<void> {
    this.reset();
    await hydrateStoredExternalBridge({
      pending,
      projectId: this.projectId,
      currentDoc: this.getContext().getDoc(),
      executeTool,
      save: this.persistence.saveExternalProposal,
      install: ({ session, run }) => {
        this.sessions.set(session.id, session);
        if (run) this.runs.set(session.id, run);
        if (session.status === 'awaiting_review') this.proposalSessionId = session.id;
      },
      publish: this.publish,
      applyAutomatic: async (count) => this.apply(
        new Set(Array.from({ length: count }, (_, index) => index)), false, false,
      ),
    });
  }

  dispose(): void { void this.disconnect().catch(() => undefined); }

  async disconnect(): Promise<void> {
    const runs = [...this.runs.values()];
    this.runs.clear(); this.approvalGate.clear();
    await Promise.all(runs.map((run) => run.disconnect()));
  }

  private reset(): void {
    this.dispose(); this.sessions = new Map();
    this.terminalRevisions = new Map(); this.sessionWarnings = new Map();
    this.proposalSessionId = null;
  }

  async execute(
    name: string,
    rawArgs: Record<string, unknown>,
    binding: ExternalBridgeBinding,
    signal?: AbortSignal,
  ): Promise<unknown> {
    throwIfExternalCallCancelled(signal);
    const invocationArgs = effectiveToolInvocationArgs(
      name,
      validateExternalInvocation(name, rawArgs),
    );
    if (name === 'list_edit_sessions' || name === 'recover_edit_session') {
      return executeExternalSessionRecovery(name, rawArgs, invocationArgs, binding, {
        projectId: this.projectId,
        sessions: this.sessions,
        currentRevision: () => revisionOf(this.getContext().getDoc()),
        info: (session) => this.info(session),
        requireSession: (sessionId) => this.requireSession(sessionId),
        discard: (session) => this.discard(session),
        markStale: (session) => this.markTerminal(session, 'stale'),
        rebase: (session) => this.rebaseDraft(session),
      });
    }
    if (name === 'begin_edit_session') {
      await validateBridgeBinding(this.validationContext(), binding);
      throwIfExternalCallCancelled(signal);
      return this.begin(invocationArgs.clientName, invocationArgs.approvalMode, invocationArgs.reuseExisting);
    }
    if (isExternalGlobalReadTool(name)) {
      await validateBridgeBinding(this.validationContext(), binding);
      throwIfExternalCallCancelled(signal);
      return executeExternalGlobalReadTool(
        this.projectId, name, invocationArgs,
        this.getContext(),
        signal,
      );
    }
    const sessionId = externalSessionId(rawArgs);
    const session = this.sessions.get(sessionId);
    if (name === 'discard_edit_session') {
      if (!session) {
        await validateBridgeBinding(this.validationContext(), binding);
        throw new ExternalEditSessionOutcomeError('rejected', `Unknown edit session ${sessionId}`);
      }
      throwIfExternalCallCancelled(signal);
      return this.discard(session);
    }
    if (name === 'get_edit_session') {
      if (!session) {
        await validateBridgeBinding(this.validationContext(), binding);
        throw new ExternalEditSessionOutcomeError('rejected', `Unknown edit session ${sessionId}`);
      }
      await this.validateTerminalReadBinding(binding, session);
      throwIfExternalCallCancelled(signal);
      return this.info(session);
    }
    await validateBridgeBinding(this.validationContext(), binding);
    throwIfExternalCallCancelled(signal);
    if (name === 'edit_item' && invocationArgs.expectedRevision !== undefined) {
      if (invocationArgs.expectedRevision !== this.getContext().commands.commandRevision()) {
        throw new ExternalEditSessionOutcomeError('stale', 'expectedRevision mismatch');
      }
      delete invocationArgs.expectedRevision; // private draft revisions are separate from the bound project
    }
    const requiredSession = session ?? this.requireSession(sessionId);
    if (name === 'review_edit_session') {
      return this.review(requiredSession, invocationArgs.summary, signal);
    }
    if (isExternalRealTool(name, invocationArgs)) {
      return this.runRealTool(requiredSession, name, invocationArgs, signal);
    }
    return this.runEditorTool(requiredSession, name, invocationArgs, signal);
  }

  private runRealTool(session: ExternalEditSession, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return executeRealTool({ approvalGate: this.approvalGate, onGuardRequest: () => this.onGuardRequest, requireRun: (sessionId) => this.requireRun(sessionId), getContext: this.getContext }, session, name, args, signal);
  }
  async confirmRealTool(guardId: string, allow: boolean): Promise<void> {
    return resolveRealToolGuard({ approvalGate: this.approvalGate, runs: this.runs }, guardId, allow);
  }
  pendingGuard(): ExternalGuardRequest | null { return readPendingGuard(this.approvalGate); }

  async apply(
    selected: Set<number>,
    force = false,
    exposeProposal = true,
    signal?: AbortSignal,
  ): Promise<void> {
    const session = this.currentProposalSession();
    const proposal = session?.proposal;
    if (!session || !proposal) return;
    const run = this.requireRun(session.id);
    await run.confirmOwnership();
    throwIfExternalCallCancelled(signal);
    const context = this.getContext();
    const committed = await commitExternalProposal({
      projectId: this.projectId,
      session,
      proposal,
      selected,
      force,
      exposeProposal,
      signal,
      context,
      persistence: this.persistence,
      publishStale: () => this.publish({ proposal, stale: true }),
      markTerminal: (status) => this.markTerminal(session, status),
    });
    if (committed.status === 'stale-exposed') return;
    await this.finishCommittedApply(
      session, committed.result, committed.appliedOperationCount, committed.indexUpdated,
    );
  }
  private async finishCommittedApply(
    session: ExternalEditSession, result: ProjectDoc, appliedOperationCount: number,
    indexUpdated: boolean,
  ): Promise<void> {
    let warning: string | undefined;
    this.finishInMemory(session, 'applied', appliedOperationCount, revisionOf(result));
    try {
      await this.recordRunTerminal(session, 'applied');
    } catch {
      warning = warning ? `${warning} The applied run ledger could not be finalized.`
        : 'The edit was applied, but the run ledger could not be finalized.';
    }
    if (!indexUpdated) warning = warning ? `${warning} ${EXTERNAL_PROJECT_INDEX_WARNING}` : EXTERNAL_PROJECT_INDEX_WARNING;
    if (warning) this.sessionWarnings.set(session.id, warning);
  }

  /** Discard the edit sessions orphaned by a disconnected MCP transport. */
  discardOwnerSessions(sessionIds: readonly string[]): Promise<void> {
    return discardOrphanedExternalSessions(
      sessionIds, this.sessions, (session) => this.discard(session),
    );
  }

  async reject(): Promise<void> {
    const session = this.currentProposalSession();
    if (!session) return;
    await this.requireRun(session.id).confirmOwnership();
    await this.complete(session, 'rejected');
  }

  private async begin(clientName: unknown, approvalMode: unknown, reuseExisting?: unknown): Promise<unknown> {
    const active = findActiveExternalSession(this.sessions);
    if (active) {
      if (reuseExisting === true) {
        return this.info(active);
      }
      throw new ExternalEditSessionOutcomeError(
        'rejected',
        'An edit session is already active. Call list_edit_sessions to inspect it before recovery or discard.',
      );
    }
    const session = createExternalEditSession(this.getContext().getDoc(), clientName, approvalMode);
    const run = await ExternalSessionRunLedger.start(this.projectId, session.clientName, session.id, 'external-connected', executeTool);
    this.runs.set(session.id, run);
    this.sessions.set(session.id, session);
    await this.persistence.saveExternalProposal(this.projectId,
      storedExternalSession(session, 'drafting', undefined, run.runId));
    return this.info(session);
  }

  private async review(
    session: ExternalEditSession,
    summary: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    throwIfExternalCallCancelled(signal);
    const run = this.requireRun(session.id);
    const reviewResult = reviewExternalEditSession(session, summary);
    const reviewed = reviewResult.proposal
      ? {
        ...reviewResult,
        proposal: { ...reviewResult.proposal, agentRunId: run.runId },
      }
      : reviewResult;
    const proposalId = reviewed.proposal?.id;
    if (proposalId) await run.proposal(proposalId, 'created');
    await this.persistence.saveExternalProposal(this.projectId, storedExternalSession(reviewed));
    if (signal?.aborted) {
      await this.markTerminal(reviewed, 'cancelled');
      throwIfExternalCallCancelled(signal);
    }
    this.sessions.set(session.id, reviewed);
    this.proposalSessionId = reviewed.id;
    if (reviewed.approvalMode === 'auto') {
      const count = reviewed.proposal?.options[0].operations.length ?? 0;
      await this.apply(
        new Set(Array.from({ length: count }, (_, index) => index)),
        false,
        false,
        signal,
      );
      return this.info(this.requireSession(reviewed.id));
    }
    const stale = Boolean(reviewed.proposal && isProposalStale(reviewed.proposal, this.getContext().getDoc()));
    this.publish({ proposal: reviewed.proposal, stale });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return this.info(reviewed);
  }

  /** Rebase a drafting session onto the live project and persist its checkpoint. */
  private async rebaseDraft(session: ExternalEditSession): Promise<ExternalEditSession | null> {
    const rebased = rebaseExternalEditSession(session, this.getContext().getDoc());
    const run = this.runs.get(session.id);
    if (!rebased || !run || this.sessions.get(session.id) !== session) return null;
    await this.persistence.saveExternalProposal(this.projectId,
      storedExternalSession(rebased, 'drafting', undefined, run.runId));
    this.sessions.set(session.id, rebased);
    return rebased;
  }

  private async discard(session: ExternalEditSession): Promise<unknown> {
    if (!EXTERNAL_ACTIVE_STATUSES.has(session.status)) return this.info(session);
    await this.markTerminal(session, 'cancelled');
    return this.info(this.requireSession(session.id));
  }

  private async runEditorTool(
    session: ExternalEditSession,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const run = this.requireRun(session.id);
    const executed = await run.executeDraftTool({
      session,
      name,
      args,
      context: this.getContext(),
      signal,
      markStale: () => this.markTerminal(session, 'stale'),
    });
    // Session-management calls run concurrently with draft tools, so the draft
    // may have been discarded, recovered or reviewed while this tool ran. Never
    // write a late result back over a session that is no longer drafting.
    const current = this.sessions.get(session.id);
    if (current !== session || current.status !== 'drafting') {
      throw new ExternalEditSessionOutcomeError(
        'cancelled',
        `Edit session ${session.id} changed while ${name} was running; its result was discarded.`,
      );
    }
    await this.persistence.saveExternalProposal(this.projectId,
      storedExternalSession(executed.session, 'drafting', undefined, run.runId));
    this.sessions.set(session.id, executed.session);
    return executed.result;
  }

  private validationContext(): BridgeValidationContext {
    return {
      projectId: this.projectId,
      editorInstanceId: this.editorInstanceId,
      sessions: this.sessions,
      currentDoc: () => this.getContext().getDoc(),
      terminalRevision: (sessionId) => this.terminalRevisions.get(sessionId),
      markStale: (session) => this.markTerminal(session, 'stale'),
    };
  }

  private validateTerminalReadBinding(binding: ExternalBridgeBinding, session: ExternalEditSession): Promise<void> {
    return validateTerminalReadBinding(this.validationContext(), binding, session);
  }

  private requireSession(sessionId: string): ExternalEditSession {
    return requireEditSession(this.sessions, sessionId);
  }

  private requireRun(sessionId: string): ExternalSessionRunLedger {
    const run = this.runs.get(sessionId);
    if (!run) throw new Error(`Agent run for edit session ${sessionId} is unavailable.`);
    return run;
  }

  private currentProposalSession(): ExternalEditSession | undefined {
    return this.proposalSessionId ? this.sessions.get(this.proposalSessionId) : undefined;
  }

  private async markTerminal(
    session: ExternalEditSession,
    status: ExternalEditSessionTerminalStatus,
    appliedOperationCount?: number,
  ): Promise<void> {
    const stored = storedExternalSession(
      session, status, appliedOperationCount, this.runs.get(session.id)?.runId,
    );
    await this.persistence.saveExternalProposal(this.projectId, stored);
    await this.recordRunTerminal(session, status);
    this.finishInMemory(session, status, appliedOperationCount);
  }

  private async recordRunTerminal(
    session: ExternalEditSession,
    status: ExternalEditSessionTerminalStatus,
  ): Promise<void> {
    await finalizeExternalSessionRun(
      session,
      status,
      this.approvalGate,
      this.runs.get(session.id),
      (guardId) => this.confirmRealTool(guardId, false),
    );
  }
  private async complete(
    session: ExternalEditSession,
    status: Extract<ExternalEditSessionTerminalStatus, 'applied' | 'rejected'>,
    appliedOperationCount?: number,
  ): Promise<void> {
    await this.markTerminal(session, status, appliedOperationCount);
  }

  private finishInMemory(
    session: ExternalEditSession,
    status: ExternalEditSessionTerminalStatus,
    appliedOperationCount?: number,
    terminalRevision?: string,
  ): void {
    this.sessions.set(session.id, finishExternalEditSession(session, status, appliedOperationCount));
    this.sessionWarnings.delete(session.id);
    if (status === 'applied' || status === 'rejected') {
      this.terminalRevisions.set(session.id, terminalRevision ?? revisionOf(this.getContext().getDoc()));
    } else {
      this.terminalRevisions.delete(session.id);
    }
    if (this.proposalSessionId === session.id) this.proposalSessionId = null;
    this.publish({ proposal: null, stale: status === 'stale' });
  }

  private info(session: ExternalEditSession): Record<string, unknown> {
    return externalSessionInfo({
      session,
      currentDoc: this.getContext().getDoc(),
      warning: this.sessionWarnings.get(session.id),
      runId: this.runs.get(session.id)?.runId,
    });
  }
}
