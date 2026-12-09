import {
  checkRevision, CommandStepError, documentDigest, planLocal, type CommandInput, localPayloadDigest, payloadDigest, readCommand, stageCommands, type CommandV1, type ProjectSnapshot,
} from './commandPlan.js';
import { requireId } from './commandRegistry.js';
import type { ProjectDoc } from './projectTypes.js';
import { initialSession, reconcileSession, snapshotStore, viewOf } from './sessionStore.js';
import { projectReduce } from './reducerProject.js';
import type { ProjectDispatch } from './reducerActions.js';
import { selectedIdsOf } from './timelineTypes.js';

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

export interface CommandCheckpoint extends ProjectSnapshot {
  readonly checkpointVersion: 1;
  readonly past: readonly ProjectDoc[];
  readonly future: readonly ProjectDoc[];
  readonly receipts: readonly CommandReceipt[];
}

/** One owner per project. Revisions and receipts are outside ProjectDoc so undo can
 * restore the exact old root without rewinding either the clock or idempotency. */
export function createCommandBus(initial: ProjectSnapshot | CommandCheckpoint) {
  requireId(initial.projectId, 'projectId');
  checkRevision(initial.revision);
  const content = snapshotStore(Object.freeze({ projectId: initial.projectId, revision: initial.revision, doc: initial.doc }));
  const session = snapshotStore(initialSession(initial.doc));
  // Project-bound: commandId is unique in this ledger; a different digest is a conflict.
  // Receipts retain only scalars, never old document roots.
  const receipts = new Map<string, CommandReceipt>();
  let past: ProjectDoc[] = [], future: ProjectDoc[] = [];
  if ('checkpointVersion' in initial) {
    if (initial.checkpointVersion !== 1) throw new Error('Unsupported command checkpoint');
    const stack = (docs: readonly ProjectDoc[]) => {
      if (!Array.isArray(docs) || docs.length > HISTORY_LIMIT || docs.some(d =>
        d?.version !== initial.doc.version || !Array.isArray(d.timelines) || !Array.isArray(d.assets)
        || !d.timelines.some((t: ProjectDoc['timelines'][number]) => t.id === d.activeTimelineId))) {
        throw new Error('Invalid command checkpoint history');
      }
      return [...docs];
    };
    past = stack(initial.past);
    future = stack(initial.future);
    for (const receipt of initial.receipts) {
      requireId(receipt.commandId, 'commandId');
      checkRevision(receipt.previousRevision);
      if (receipt.status !== 'applied' || receipt.projectId !== initial.projectId || receipts.has(receipt.commandId)
        || typeof receipt.contentChanged !== 'boolean' || !/^[a-f0-9]{64}$/.test(receipt.payloadDigest)
        || receipt.revision !== receipt.previousRevision + Number(receipt.contentChanged)
        || receipt.revision > initial.revision) throw new Error('Invalid checkpoint receipt');
      receipts.set(receipt.commandId, Object.freeze({ ...receipt }));
    }
  }
  let lastGesture: string | undefined;
  let localGesture: string | undefined;
  let tail = Promise.resolve();

  const reject = (status: CommandRejection['status'], reason: string, failedIndex?: number): CommandRejection => ({
    status, reason, revision: content.reader.getSnapshot().revision, ...(failedIndex === undefined ? {} : { failedIndex }),
  });
  const invalid = (error: unknown) => reject('invalid', error instanceof Error ? error.message : 'Invalid command',
    error instanceof CommandStepError ? error.index : undefined);

  function commit(cmd: CommandV1, digest: string): CommandResult {
    if (cmd.projectId !== initial.projectId) return reject('conflict', 'Wrong projectId');
    if (digest !== cmd.payloadDigest) return reject('conflict', 'Incorrect payloadDigest');
    const before = content.reader.getSnapshot();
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
    if (contentChanged && cmd.gestureId !== localGesture) localGesture = undefined;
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
    const result = tail.then(async () => commit(captured, await payloadDigest(captured)));
    tail = result.then(() => {}, () => {});
    return result;
  }

  function projectedDoc(): ProjectDoc {
    const { doc } = content.reader.getSnapshot();
    const sessionState = session.reader.getSnapshot();
    let changed = doc.activeTimelineId !== sessionState.activeTimelineId;
    const timelines = doc.timelines.map(t => {
      const ids = viewOf(sessionState, t.id).selectedIds, old = selectedIdsOf(t);
      if (ids.length === old.length && ids.every((id, i) => id === old[i])) return t;
      changed = true;
      return { ...t, selectedId: ids.at(-1) ?? null, selectedIds: [...ids] };
    });
    return changed ? { ...doc, timelines, activeTimelineId: sessionState.activeTimelineId } : doc;
  }

  // Legacy editor controls are synchronous. Reduce once at planning time, then
  // publish the resulting edit via the very same validator, ledger and history.
  // Neither asynchronous imports nor pointer releases have a second writer.
  const dispatchLocal: ProjectDispatch = action => {
    const before = content.reader.getSnapshot(), view = session.reader.getSnapshot();
    const timelineId = view.activeTimelineId;
    if (action.type === 'history.beginGesture') { localGesture ??= crypto.randomUUID(); return; }
    if (action.type === 'history.endGesture') { localGesture = undefined; return; }
    let input: CommandInput | readonly CommandInput[];
    if (action.type === 'undo' || action.type === 'redo') {
      if (!(action.type === 'undo' ? past : future).length) return;
      localGesture = undefined;
      input = action;
    } else if (action.type === 'select' || action.type === 'selectMany' || action.type === 'selectAll' || action.type === 'tl.switch') {
      input = action.type === 'select' ? { type: action.type, timelineId, itemId: action.id, ...(action.mode ? { mode: action.mode } : {}) }
        : action.type === 'selectMany' ? { type: action.type, timelineId, itemIds: action.ids }
          : action.type === 'tl.switch' ? { type: 'switchTimeline', timelineId: action.id } : { type: action.type, timelineId };
    } else {
      const projected = projectedDoc();
      const result = projectReduce(projected, action);
      if (result === projected) return;
      input = [{ type: 'replaceDocument', beforeDigest: documentDigest(before.doc), doc: JSON.parse(JSON.stringify(result)) }];
    }
    const cmd = planLocal(before, input, localGesture ? { gestureId: localGesture } : {});
    const receipt = commit(cmd, cmd.payloadDigest);
    if (receipt.status !== 'applied') throw new Error(receipt.reason);
  };

  return {
    ...content.reader, sessionStore: session.reader, apply, projectedDoc, dispatchLocal,
    applyLocal(input: CommandV1): CommandResult {
      try { const cmd = readCommand(input); return commit(cmd, localPayloadDigest(cmd)); }
      catch (error) { return invalid(error); }
    },
    checkpoint: (): CommandCheckpoint => ({
      ...content.reader.getSnapshot(), checkpointVersion: 1, past: [...past], future: [...future], receipts: [...receipts.values()],
    }),
    getUndoTarget: () => past.at(-1) ?? null,
    getRedoTarget: () => future.at(-1) ?? null,
    historyDepth: () => ({ undo: past.length, redo: future.length }),
  };
}
