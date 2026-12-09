import {
  finishExternalEditSession,
  type ExternalEditSession,
  type ExternalEditSessionTerminalStatus,
} from '../../src/agent/external-edit-session.ts';
import type { ExternalSessionRunLedger } from '../../src/agent/external-run-ledger.ts';
import { ExternalEditorCallError } from './broker.ts';
import { offlineSessionInfo } from './offline-session-view.ts';
import { ACTIVE_SESSION_STATUSES, type VersionedOfflineSession } from './offline-runtime-support.ts';

/** Session/run bookkeeping for the offline edit runtime; the runtime keeps only lifecycle policy. */
export class OfflineSessionRegistry {
  readonly sessions = new Map<string, VersionedOfflineSession>();
  readonly runs = new Map<string, ExternalSessionRunLedger>();
  private readonly isDisposed: () => boolean;

  constructor(isDisposed: () => boolean) {
    this.isDisposed = isDisposed;
  }

  isCurrent(
    expected: VersionedOfflineSession,
    status?: ExternalEditSession['status'],
  ): boolean {
    const current = this.sessions.get(expected.session.id);
    return current?.session === expected.session
      && current.generation === expected.generation
      && (status === undefined || current.session.status === status);
  }

  publishSession(
    expected: VersionedOfflineSession,
    session: ExternalEditSession,
  ): VersionedOfflineSession {
    if (!this.isCurrent(expected)) {
      const outcome = this.isDisposed() ? 'cancelled' : 'stale';
      throw new ExternalEditorCallError(
        outcome,
        `Edit session ${expected.session.id} changed while an offline operation was running.`,
      );
    }
    const next = { session, generation: expected.generation + 1 };
    this.sessions.set(session.id, next);
    return next;
  }

  publishAppliedSession(
    expected: VersionedOfflineSession,
    session: ExternalEditSession,
  ): VersionedOfflineSession {
    if (this.isCurrent(expected)) return this.publishSession(expected, session);
    const current = this.sessions.get(expected.session.id);
    if (!this.isDisposed() || !current) {
      throw new ExternalEditorCallError('stale',
        `Edit session ${expected.session.id} changed while an offline operation was running.`);
    }
    const next = { session, generation: current.generation + 1 };
    this.sessions.set(session.id, next);
    return next;
  }

  finishIfCurrent(
    expected: VersionedOfflineSession,
    status: ExternalEditSessionTerminalStatus,
  ): void {
    if (this.isCurrent(expected)) {
      this.publishSession(expected, finishExternalEditSession(expected.session, status));
    }
  }

  failActiveSessions(status: Extract<ExternalEditSessionTerminalStatus, 'cancelled' | 'stale'>): void {
    for (const state of this.sessions.values()) {
      if (ACTIVE_SESSION_STATUSES[state.session.status] === true) {
        this.publishSession(state, finishExternalEditSession(state.session, status));
      }
    }
  }

  requireSession(sessionId: string): VersionedOfflineSession {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new ExternalEditorCallError('rejected', `Unknown edit session ${sessionId}`);
    }
    return state;
  }

  requireRun(sessionId: string): ExternalSessionRunLedger {
    const run = this.runs.get(sessionId);
    if (!run) throw new Error(`Agent run for offline edit session ${sessionId} is unavailable.`);
    return run;
  }

  info(session: ExternalEditSession, editorUrl: string): Record<string, unknown> {
    return offlineSessionInfo(session, editorUrl, this.runs.get(session.id)?.runId);
  }
}
