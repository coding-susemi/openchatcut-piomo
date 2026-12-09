import { commandCheckpoint, forgetCheckpoint, rememberCheckpoint } from './commandPersistence';
import { documentWriter } from './commandDocument';
import { useMemo, useState, useSyncExternalStore } from 'react';
import type { ProjectDoc, TimelineState } from './types';
import { createCommandBus, type CommandCheckpoint } from './commandBus';
import { CommandStepError } from './commandPlan';
import { activeEditorState } from './types';
import type { AnyAction, ProjectDispatch } from './reduce';
import { isHistoryControlAction, projectReduce } from './reduce';
import { buildCommands } from './storeCommandBuilder';
import type { EditorCommands } from './storeCommands';

// Re-export the reducer layer so existing importers (`from './editor/store'`) keep working.
export type { Action, AnyAction, AtomicAction, BatchAction, ProjectAction, Dispatch, ProjectDispatch } from './reduce';
export { reduce, projectReduce } from './reduce';
export type { MediaRelinkResult } from './types';
export type { AddSequenceResult, EditorCommands } from './storeCommands';

/** Content observers must never receive a new document just because the selection changed.
 * Keep a projected document for selection-aware tools and a separate root for persistence. */
type EditorBus = ReturnType<typeof createCommandBus>;
const owners = new WeakMap<EditorCommands, EditorBus>();
export const editorCommandBus = (commands: EditorCommands) => owners.get(commands);

export function createEditorStore(initial: ProjectDoc, projectId: string, checkpoint?: CommandCheckpoint) {
  if (checkpoint && checkpoint.projectId !== projectId) throw new Error('Wrong project checkpoint');
  const bus = createCommandBus(checkpoint ?? commandCheckpoint(initial, projectId) ?? { projectId, doc: initial, revision: 0 });
  let previousRoot: ProjectDoc | undefined;
  const remember = () => {
    if (previousRoot) forgetCheckpoint(previousRoot); // don't pin an unbounded chain through prior roots
    const checkpoint = bus.checkpoint();
    rememberCheckpoint(checkpoint);
    previousRoot = checkpoint.doc;
  };
  remember();
  bus.subscribe(remember);
  const commands = buildCommands(bus.dispatchLocal, bus.projectedDoc, documentWriter(bus));
  owners.set(commands, bus);
  const content = { getSnapshot: () => bus.getSnapshot().doc, subscribe: bus.subscribe };
  let lastContent = bus.getSnapshot(), lastSession = bus.sessionStore.getSnapshot(), projected = bus.projectedDoc();
  const getSnapshot = () => {
    if (lastContent !== bus.getSnapshot() || lastSession !== bus.sessionStore.getSnapshot()) {
      lastContent = bus.getSnapshot(); lastSession = bus.sessionStore.getSnapshot(); projected = bus.projectedDoc();
    }
    return projected;
  };
  const subscribe = (listener: () => void) => {
    const c = bus.subscribe(listener), v = bus.sessionStore.subscribe(listener);
    return () => { c(); v(); };
  };
  return { subscribe, getSnapshot, content, bus, commands };
}

export function useEditor(initial: ProjectDoc, projectId: string) {
  const [store] = useState(() => createEditorStore(initial, projectId));
  const viewDoc = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const doc = useSyncExternalStore(store.content.subscribe, store.content.getSnapshot, store.content.getSnapshot);
  const state = useMemo(() => activeEditorState(viewDoc), [viewDoc]);
  const {undo, redo} = store.bus.historyDepth();
  return { state, doc: viewDoc, contentDoc: doc, content: store.content, commands: store.commands,
    canUndo: undo > 0, canRedo: redo > 0,
    getUndoTarget: store.bus.getUndoTarget, getRedoTarget: store.bus.getRedoTarget };
}

// ── proposal draft engine ─────────────────────────────────────────────────
// Runs the agent's tools against a scratch copy of the PROJECT (so it sees its
// own pending edits, including timeline switches) WITHOUT touching the real
// store, recording every store action. The recorded actions are grouped per
// agent tool call into operations, and replayed on approve to commit atomically.
export interface DraftEngine {
  commands: EditorCommands;
  /** the draft's ACTIVE timeline (what per-clip tools operate on) */
  getState: () => TimelineState;
  /** the whole draft project (manage_timelines operates on this) */
  getDoc: () => ProjectDoc;
  /** actions recorded since the last takeActions() */
  takeActions: () => AnyAction[];
}

export function makeDraft(base: ProjectDoc): DraftEngine {
  const bus = createCommandBus({ projectId: 'draft', revision: 0, doc: base });
  const getDoc = bus.projectedDoc;
  let pending: AnyAction[] = [];
  const dispatch: ProjectDispatch = (a) => {
    // Draft is a copy of the project, replay of recorded actions, history stack and gesture merging are meaningless here.
    if (isHistoryControlAction(a)) return;
    const targetTimelineId = getDoc().activeTimelineId;
    const old = bus.getSnapshot(), view = bus.sessionStore.getSnapshot();
    bus.dispatchLocal(a);
    if (old !== bus.getSnapshot() || view !== bus.sessionStore.getSnapshot()) {
      // Stamp timeline-local actions when recorded, not when a later approval
      // happens to replay them. Project commands already carry their own target.
      if (a.type === 'batch') {
        let current = targetTimelineId;
        pending.push({ ...a, actions: a.actions.map(step => {
          const targeted = bindAction(step, current);
          if (step.type === 'tl.switch') current = step.id;
          if (step.type === 'tl.create' && step.activate !== false) current = step.timeline.id;
          return targeted;
        }) });
      } else pending.push(bindAction(a, targetTimelineId));
    }
  };
  return {
    commands: buildCommands(dispatch, getDoc, documentWriter(bus, (command, receipt) => {
      pending.push({ type: 'command.apply', command, receipt });
    })),
    getState: () => activeEditorState(getDoc()),
    getDoc,
    takeActions: () => {
      const out = pending;
      pending = [];
      return out;
    },
  };
}

function bindAction<T extends AnyAction>(step: T, targetTimelineId: string): T {
  if ('targetTimelineId' in step || step.type === 'command.apply' || step.type.startsWith('tl.') || step.type.startsWith('pool.') ||
    step.type.startsWith('design.') || step.type === 'addAsset') return step;
  return { ...step, targetTimelineId };
}

/** replay recorded actions on a base project (proposal apply, subset-safe) */
export function replayActions(base: ProjectDoc, actions: AnyAction[]): ProjectDoc {
  let doc = base;
  for (const [index, action] of actions.entries()) {
    const steps = action.type === 'batch' ? action.actions : [action];
    for (const step of steps) {
      const previousTab = doc.activeTimelineId;
      const target = 'targetTimelineId' in step ? step.targetTimelineId : previousTab;
      if (typeof target !== 'string' || !doc.timelines.some(t => t.id === target)) {
        throw new CommandStepError(index, `Missing dependency: timeline ${String(target)}`);
      }
      const scoped = target === previousTab ? doc : { ...doc, activeTimelineId: target };
      // Unlike a live UI click, a no-op against a missing target in a reviewed
      // subset is not success: the operation creating its target may be unchecked.
      if (step.type === 'setVolume' || step.type === 'move' || step.type === 'retime'
        || step.type === 'remove' || step.type === 'updateProps' || step.type === 'setItemTranscript') {
        const timeline = scoped.timelines.find(t => t.id === target);
        if (!timeline?.items.some(item => item.id === step.id)) {
          throw new CommandStepError(index, `Missing dependency: item ${step.id}`);
        }
      }
      const next = projectReduce(scoped, step);
      doc = next === scoped ? doc : target === previousTab ? next : { ...next, activeTimelineId: previousTab };
    }
  }
  return doc;
}
