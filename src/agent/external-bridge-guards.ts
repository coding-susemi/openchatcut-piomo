import type { AgentContext } from './context';
import {
  ExternalEditSessionOutcomeError, type ExternalEditSession,
} from './external-edit-session';
import type { ExternalGuardRequest } from './external-bridge-types';
import { formatToolApprovalDetails } from './approval-details';
import { redactTextForAgentRuntime } from './runtime-artifact';
import { invocationFromApproval, type ExternalSessionRunLedger } from './external-run-ledger';
import type { ExternalApprovalGate } from './external-approval-gate';

export interface RealToolGuardHost {
  readonly approvalGate: ExternalApprovalGate;
  onGuardRequest(): ((request: ExternalGuardRequest) => void) | null;
  requireRun(sessionId: string): ExternalSessionRunLedger;
  getContext(): AgentContext;
}

export async function runRealTool(
  host: RealToolGuardHost,
  session: ExternalEditSession,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (session.status !== 'drafting') {
    throw new ExternalEditSessionOutcomeError(
      'rejected',
      `Edit session ${session.id} is ${session.status}; real-project tools require drafting status.`,
    );
  }
  const run = host.requireRun(session.id);
  const operationId = typeof args.operationId === 'string' ? args.operationId : undefined;
  const approved = await host.approvalGate.consume({
    sessionId: session.id, runId: run.runId, tool: name, args, operationId,
  });
  if (!approved) {
    // auto (YOLO) sessions skip the confirmation card entirely — the
    // client explicitly opted into unapproved real-project execution.
    if (session.approvalMode === 'auto') {
      const invocation = await run.requested(name, args);
      return run.executeApprovedTool(invocation, args, host.getContext(), signal);
    }
    return requestRealToolApproval(host, session, run, name, args);
  }
  return run.executeApprovedTool(
    invocationFromApproval(approved),
    args,
    host.getContext(),
    signal,
  );
}

async function requestRealToolApproval(
  host: Pick<RealToolGuardHost, 'approvalGate' | 'onGuardRequest'>,
  session: ExternalEditSession,
  run: ExternalSessionRunLedger,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const invocation = await run.requested(tool, args);
  const presentation = formatToolApprovalDetails(tool, args);
  const guard = await host.approvalGate.request({
    sessionId: session.id,
    runId: run.runId,
    toolCallId: invocation.toolCallId,
    tool,
    argsDigest: invocation.argsDigest,
    operationId: invocation.operationId,
    summary: presentation.summary,
    details: presentation.details,
  }, (entry) => run.approvalRequested(entry));
  host.onGuardRequest()?.({
    kind: 'real_tool_confirmation', id: guard.guardId, sessionId: session.id, tool,
    summary: guard.summary, details: guard.details,
    argsDigest: guard.argsDigest,
    operationId: guard.operationId ? redactTextForAgentRuntime(guard.operationId) : undefined,
  });
  return {
    needs_confirmation: true,
    confirmationId: guard.guardId,
    tool,
    status: 'pending',
    note: '这个操作会作用于真实工程。请在 OpenChatCut 中确认后重试同一次调用。',
  };
}

export async function confirmRealTool(
  deps: {
    readonly approvalGate: ExternalApprovalGate;
    readonly runs: ReadonlyMap<string, ExternalSessionRunLedger>;
  },
  guardId: string,
  allow: boolean,
): Promise<void> {
  await deps.approvalGate.resolve(guardId, allow, async (binding, decision) => {
    const run = deps.runs.get(binding.sessionId);
    if (!run || run.runId !== binding.runId) {
      throw new Error(`Agent run ${binding.runId} is not active.`);
    }
    await run.approvalDecision(binding, decision);
  });
}

export function pendingGuard(approvalGate: ExternalApprovalGate): ExternalGuardRequest | null {
  const pending = approvalGate.pending();
  return pending ? {
    kind: 'real_tool_confirmation', id: pending.guardId, sessionId: pending.sessionId, tool: pending.tool,
    summary: pending.summary, details: pending.details,
    argsDigest: pending.argsDigest,
    operationId: pending.operationId ? redactTextForAgentRuntime(pending.operationId) : undefined,
  } : null;
}
