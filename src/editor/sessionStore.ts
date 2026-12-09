import type { ProjectDoc } from './projectTypes.js';
import { selectedIdsOf, type Timeline } from './timelineTypes.js';
import { parseTickString, type TickString } from './ticks.js';

export type SessionCommand = { timelineId: string } & (
  | { type: 'select'; itemId: string | null; mode?: 'replace' | 'add' | 'toggle' }
  | { type: 'selectMany'; itemIds: readonly string[] }
  | { type: 'selectAll' }
  | { type: 'setPlayhead'; tick: TickString }
  | { type: 'setHover'; itemId: string | null }
  | { type: 'switchTimeline' }
);

export interface TimelineView {
  readonly selectedIds: readonly string[]; // primary = last
  readonly playheadTick: TickString;
  readonly hoveredItemId: string | null;
}

export interface SessionState {
  readonly activeTimelineId: string;
  readonly views: Readonly<Record<string, TimelineView>>;
}

const emptyView: TimelineView = Object.freeze({
  selectedIds: Object.freeze([]), playheadTick: '0', hoveredItemId: null,
});

export function viewOf(state: SessionState, timelineId: string): TimelineView {
  return Object.hasOwn(state.views, timelineId) ? state.views[timelineId]! : emptyView;
}

function withView(state: SessionState, id: string, view: TimelineView): SessionState {
  return { ...state, views: { ...state.views, [id]: view } };
}

export function initialSession(doc: ProjectDoc): SessionState {
  // Read legacy selections once. No command writes them back into the document.
  const views = Object.fromEntries(doc.timelines.flatMap(timeline => {
    const ids = selectedIdsOf(timeline);
    if (!ids.length) return [];
    const live = new Set(timeline.items.map(item => item.id));
    return [[timeline.id, { ...emptyView, selectedIds: ids.filter(id => live.has(id)) }]];
  }));
  return { activeTimelineId: doc.activeTimelineId, views };
}

const sessionTypes: ReadonlySet<string> = new Set<SessionCommand['type']>([
  'select', 'selectMany', 'selectAll', 'setPlayhead', 'setHover', 'switchTimeline',
]);
export const isSessionCommand = (cmd: { type: string }): cmd is SessionCommand => sessionTypes.has(cmd.type);

function select(view: TimelineView, ids: readonly string[]): TimelineView {
  return ids.length === view.selectedIds.length && ids.every((id, i) => id === view.selectedIds[i])
    ? view : { ...view, selectedIds: [...ids] };
}

/** Pure reduction so a mixed content/view batch can stage both before publishing either. */
export function applySession(state: SessionState, timeline: Timeline, cmd: SessionCommand): SessionState {
  if (cmd.timelineId !== timeline.id) throw new Error('Wrong session timeline');
  const view = viewOf(state, timeline.id);
  const itemId = (id: unknown) => {
    if (typeof id !== 'string' || !id.trim() || !timeline.items.some(item => item.id === id)) {
      throw new Error('Unknown session item');
    }
    return id;
  };
  let next: TimelineView;
  switch (cmd.type) {
    case 'select': {
      const mode = cmd.mode === undefined ? 'replace' : cmd.mode;
      if (mode !== 'replace' && mode !== 'add' && mode !== 'toggle') throw new Error('Invalid selection mode');
      if (cmd.itemId === null) { next = select(view, []); break; }
      const id = itemId(cmd.itemId);
      const ids = view.selectedIds;
      next = select(view, mode === 'replace' ? [id] : !ids.includes(id) ? [...ids, id]
        : mode === 'toggle' ? ids.filter(other => other !== id) : ids);
      break;
    }
    case 'selectMany': {
      if (!Array.isArray(cmd.itemIds)) throw new Error('Expected itemIds');
      const live = new Set(timeline.items.map(item => item.id));
      if (!cmd.itemIds.every(id => live.has(id))) throw new Error('Unknown selection item');
      next = select(view, [...new Set(cmd.itemIds)]);
      break;
    }
    case 'selectAll': next = select(view, timeline.items.map(item => item.id)); break;
    case 'setPlayhead':
      parseTickString(cmd.tick);
      next = cmd.tick === view.playheadTick ? view : { ...view, playheadTick: cmd.tick };
      break;
    case 'setHover': {
      const hoveredItemId = cmd.itemId === null ? null : itemId(cmd.itemId);
      next = hoveredItemId === view.hoveredItemId ? view : { ...view, hoveredItemId };
      break;
    }
    case 'switchTimeline':
      return state.activeTimelineId === timeline.id ? state : { ...state, activeTimelineId: timeline.id };
  }
  return next === view ? state : withView(state, timeline.id, next);
}

/** A removed (or undone) clip must not remain a selection target. Never undo a user's view. */
export function reconcileSession(state: SessionState, doc: ProjectDoc): SessionState {
  let next = state;
  for (const [id, view] of Object.entries(state.views)) {
    if (!view.selectedIds.length && view.hoveredItemId === null) continue;
    const timeline = doc.timelines.find(t => t.id === id);
    const live = new Set(timeline?.items.map(item => item.id));
    let updated = select(view, view.selectedIds.filter(itemId => live.has(itemId)));
    if (view.hoveredItemId !== null && !live.has(view.hoveredItemId)) updated = { ...updated, hoveredItemId: null };
    if (updated !== view) next = withView(next, id, updated);
  }
  return next;
}

export interface SnapshotReader<T> {
  getSnapshot: () => T;
  subscribe: (listener: () => void) => () => void;
}

/** The bus owns writes; readers can subscribe to view and content changes independently. */
export function snapshotStore<T>(initial: T) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const reader: SnapshotReader<T> = {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return {
    reader,
    set(next: T) { snapshot = next; },
    notify() { for (const listener of listeners) listener(); },
  };
}
