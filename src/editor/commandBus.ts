import {
  checkRevision, CommandStepError, payloadDigest, readCommand, stageCommands, type CommandV1, type ProjectSnapshot,
} from './commandPlan.js';
import { requireId } from './commandRegistry.js';
import type { ProjectDoc } from './projectTypes.js';
import { initialSession, reconcileSession, snapshotStore } from './sessionStore.js';

export type { CommandV1, ProjectSnapshot } from './commandPlan.js';
export interface CommandReceipt {
  readonly status: 'applied';
  readonly projectId: string;
  readonly commandId: string;
  readonly payloadDigest: string;
  readonly previousRevision: number;
  readonly revision: number;
  readonly contentChanged: boolean;
}
export interface CommandRejection {
  readonly status: 'invalid' | 'conflict' | 'stale';
  readonly revision: number;
  readonly reason: string;
  readonly failedIndex?: number;
}
export type CommandResult = CommandReceipt | CommandRejection;
const HISTORY_LIMIT = 100;
const push = (stack: readonly ProjectDoc[], doc: ProjectDoc) => [...stack.slice(1 - HISTORY_LIMIT), doc];

/** One owner per project. Revisions and receipts are outside ProjectDoc so undo can
 * restore the exact old root without rewinding either the clock or idempotency. */
export function createCommandBus(initial: ProjectSnapshot) {
  requireId(initial.projectId, 'projectId');
  checkRevision(initial.revision);
  const content = snapshotStore(Object.freeze({ ...initial }));
  const session = snapshotStore(initialSession(initial.doc));
  // Project-bound: commandId is unique in this ledger; a different digest is a conflict.
  // Receipts retain only scalars, never old document roots.
  const receipts = new Map<string, CommandReceipt>();
  let past: ProjectDoc[] = [], future: ProjectDoc[] = [];
  let lastGesture: string | undefined;
  let tail = Promise.resolve();

  const reject = (status: CommandRejection['status'], reason: string, failedIndex?: number): CommandRejection => ({
    status, reason, revision: content.reader.getSnapshot().revision, ...(failedIndex === undefined ? {} : { failedIndex }),
  });
  const invalid = (error: unknown) => reject('invalid', error instanceof Error ? error.message : 'Invalid command',
    error instanceof CommandStepError ? error.index : undefined);

  async function execute(cmd: CommandV1): Promise<CommandResult> {
    const before = content.reader.getSnapshot();
    if (cmd.projectId !== before.projectId) return reject('conflict', 'Wrong projectId');
    if (await payloadDigest(cmd) !== cmd.payloadDigest) return reject('conflict', 'Incorrect payloadDigest');
    const cached = receipts.get(cmd.commandId);
    if (cached) return cached.payloadDigest === cmd.payloadDigest ? cached : reject('conflict', 'commandId reused');
    if (cmd.expectedRevision !== before.revision) return reject('stale', 'expectedRevision mismatch');

    const beforeSession = session.reader.getSnapshot();
    let doc = before.doc, view = beforeSession;
    let nextPast = past, nextFuture = future, gesture = lastGesture;
    const first = cmd.commands[0]!;
    try {
      if (first.type === 'undo' || first.type === 'redo') {
        const undo = first.type === 'undo';
        const stack = undo ? past : future;
        if (!stack.length) return reject('invalid', `Nothing to ${first.type}`);
        doc = stack[stack.length - 1]!;
        nextPast = undo ? past.slice(0, -1) : push(past, before.doc);
        nextFuture = undo ? push(future, before.doc) : future.slice(0, -1);
        gesture = undefined;
        view = reconcileSession(view, doc);
      } else {
        ({ doc, session: view } = stageCommands(doc, view, cmd.commands));
        if (doc !== before.doc) {
          // A gesture ID groups consecutive content commits, not an ambient UI mode:
          // independent commands cannot accidentally inherit an open drag.
          if (!cmd.gestureId || cmd.gestureId !== lastGesture) nextPast = push(past, before.doc);
          nextFuture = [];
          gesture = cmd.gestureId;
        }
      }
      if (doc !== before.doc) checkRevision(before.revision + 1);
    } catch (error) {
      return invalid(error); // neither store, history, ledger nor listeners have been touched
    }

    const contentChanged = doc !== before.doc;
    const revision = before.revision + Number(contentChanged);
    const receipt: CommandReceipt = Object.freeze({ status: 'applied', projectId: cmd.projectId,
      commandId: cmd.commandId, payloadDigest: cmd.payloadDigest, previousRevision: before.revision, revision, contentChanged });
    past = nextPast;
    future = nextFuture;
    lastGesture = gesture;
    receipts.set(cmd.commandId, receipt);
    if (contentChanged) content.set(Object.freeze({ projectId: before.projectId, doc, revision }));
    if (view !== beforeSession) session.set(view);
    // Publish only after BOTH roots, history and receipt have been installed.
    if (contentChanged) content.notify();
    if (view !== beforeSession) session.notify();
    return receipt;
  }

  function apply(input: unknown): Promise<CommandResult> {
    let captured: CommandV1;
    try { captured = readCommand(input); } catch (error) { return Promise.resolve(invalid(error)); }
    // Portable WebCrypto hashing is async. Serialize hash/check/commit in submission
    // order so overlapping UI/MCP calls cannot both pass the same revision check.
    const result = tail.then(() => execute(captured));
    tail = result.then(() => {}, () => {});
    return result;
  }

  return {
    ...content.reader, sessionStore: session.reader, apply,
    historyDepth: () => ({ undo: past.length, redo: future.length }),
  };
}
