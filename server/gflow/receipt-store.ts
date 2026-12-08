import { claimGflowReceipt, readGflowReceipt, updateGflowReceipt } from '../storage/sqlite-store.ts';
import type { GflowFailure } from './errors.ts';

const LEASE_MS = 30_000;
interface Lease { readonly id: string; readonly pid: number; readonly until: number; readonly role: 'dispatch' | 'recovery' }
const leaseFor = (id: string, role: Lease['role']): Lease => ({ id, pid: process.pid, until: Date.now() + LEASE_MS, role });

export type GflowKind = 'image' | 'video';
export interface GflowResultSnapshot {
  readonly source: string;
  readonly kind: GflowKind;
  readonly bytes: number;
}

export interface GflowIdentity {
  readonly operationId: string;
  readonly projectId: string;
  readonly fingerprint: string;
  readonly kind: GflowKind;
}

export interface GflowReceipt extends GflowIdentity {
  readonly state: 'prepared' | 'dispatch_fenced' | 'completed' | 'failed' | 'submission_unknown';
  readonly maxCredits: number;
  readonly mediaId?: string;
  readonly resultSnapshot?: GflowResultSnapshot;
  readonly retryable?: false;
  readonly failure?: GflowFailure;
  readonly lease?: Lease | null;
}

export function claimReceipt(identity: GflowIdentity, maxCredits: number): boolean {
  if (!identity.projectId || !identity.operationId || !identity.fingerprint
    || !Number.isSafeInteger(maxCredits) || maxCredits < (identity.kind === 'video' ? 1 : 0)) {
    throw new Error('Invalid Gflow receipt');
  }
  const { operationId, projectId, fingerprint, kind } = identity;
  return claimGflowReceipt({ operationId, projectId, fingerprint, kind, maxCredits, state: 'prepared' });
}

export const readReceipt = readGflowReceipt;

export function matchedReceipt(identity: GflowIdentity): GflowReceipt | null {
  const row = readReceipt(identity.operationId);
  if (row && (row.projectId !== identity.projectId || row.fingerprint !== identity.fingerprint
    || row.kind !== identity.kind)) throw new Error('Gflow operation identity conflict');
  return row;
}

export function fenceReceipt(operationId: string, ownerId: string): GflowReceipt {
  return updateGflowReceipt(operationId, (row) => {
    if (row.state !== 'prepared') throw new Error('Gflow operation already fenced');
    return { state: 'dispatch_fenced', lease: leaseFor(ownerId, 'dispatch') };
  });
}

/** An expired timer alone doesn't prove the local writer stopped (debugger pause,
 * machine sleep). Never clean a directory that a live owner could still write. */
function occupied(lease: Lease): boolean {
  if (lease.until > Date.now()) return true;
  try { process.kill(lease.pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

class UnchangedReceipt {
  readonly row: GflowReceipt;
  constructor(row: GflowReceipt) { this.row = row; }
}

export function acquireRecovery(operationId: string, projectId: string, ownerId: string) {
  try {
    const row = updateGflowReceipt(operationId, (current) => {
      if (current.projectId !== projectId) throw new Error('Unknown Gflow receipt for project');
      if (current.state !== 'dispatch_fenced' || (current.lease && occupied(current.lease))) {
        throw new UnchangedReceipt(current); // roll back; even updated_at remains untouched
      }
      return { state: current.state, lease: leaseFor(ownerId, 'recovery') };
    });
    return { acquired: true, row };
  } catch (error) {
    if (error instanceof UnchangedReceipt) return { acquired: false, row: error.row };
    throw error;
  }
}

export async function withReceiptLease(
  operationId: string, ownerId: string, work: () => Promise<GflowReceipt>,
): Promise<GflowReceipt> {
  function mutate(release: boolean) {
    try {
      return updateGflowReceipt(operationId, (row) => {
        if (row.state !== 'dispatch_fenced') throw new UnchangedReceipt(row);
        if (row.lease?.id !== ownerId) throw new Error('Lost Gflow receipt ownership');
        return { state: row.state, lease: release ? null : leaseFor(ownerId, row.lease.role) };
      });
    } catch (error) {
      if (error instanceof UnchangedReceipt) return error.row;
      throw error;
    }
  }
  let renewalError: unknown;
  const timer = setInterval(() => {
    try { mutate(false); } catch (error) { renewalError = error; }
  }, LEASE_MS / 3).unref();
  try {
    await work();
    if (renewalError) throw renewalError;
  } finally {
    clearInterval(timer);
    mutate(true);
  }
  return readReceipt(operationId)!;
}

type Outcome = { state: 'dispatch_fenced'; mediaId: string }
  | { state: 'completed'; resultSnapshot: GflowResultSnapshot }
  | { state: 'failed' | 'submission_unknown'; retryable: false; failure?: GflowFailure };

export function recordOutcome(operationId: string, outcome: Outcome, ownerId: string): GflowReceipt {
  return updateGflowReceipt(operationId, (row) => {
    if (row.state !== 'dispatch_fenced') throw new Error('Gflow operation is not dispatch-fenced');
    if (row.lease?.id !== ownerId) throw new Error('Lost Gflow receipt ownership');
    if (outcome.state === 'dispatch_fenced' && row.mediaId && row.mediaId !== outcome.mediaId) {
      throw new Error('Conflicting Gflow media ID');
    }
    return outcome.state === 'dispatch_fenced' ? outcome : { ...outcome, lease: null };
  });
}
