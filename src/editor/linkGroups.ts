import type { TimelineItem, TimelineLinkGroup, TimelineLinkMode, TimelineState, TrackId } from './types.js';
import { reconcileTimelineCaptionReferences } from '../captions/reconcileSources.js';
import { framePositionToTick, frameRateFromFps, legacyNumberRatio, floorDiv, parseTickString } from './ticks.js';
import { itemTickWindow, timingPatch } from './reducerTickTiming.js';
import { clampMoveDeltaToTrackGaps } from './trackCollision';

const unique = (ids: readonly string[]): string[] => [...new Set(ids)];
const LINKED_MODES: ReadonlySet<TimelineLinkMode> = new Set(['linked']);
const MOVE_LOCK_MODES: ReadonlySet<TimelineLinkMode> = new Set(['linked', 'sync-lock']);

function memberIds(
  state: Pick<TimelineState, 'linkGroups'>,
  seeds: readonly string[],
  modes: ReadonlySet<TimelineLinkMode>,
): string[] {
  const result = new Set(seeds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of state.linkGroups ?? []) {
      if (!modes.has(group.mode) || !group.itemIds.some((id) => result.has(id))) continue;
      for (const id of group.itemIds) {
        if (result.has(id)) continue;
        result.add(id);
        changed = true;
      }
    }
  }
  return [...result];
}

export function linkedItemIds(state: Pick<TimelineState, 'linkGroups'>, seeds: readonly string[]): string[] {
  return memberIds(state, seeds, LINKED_MODES);
}

export function moveLockedItemIds(state: Pick<TimelineState, 'linkGroups'>, seeds: readonly string[]): string[] {
  return memberIds(state, seeds, MOVE_LOCK_MODES);
}

export function maintainLinkGroups(
  groups: readonly TimelineLinkGroup[] | undefined,
  remainingItemIds: ReadonlySet<string>,
): TimelineLinkGroup[] | undefined {
  if (!groups) return undefined;
  const next = groups.flatMap((group) => {
    const itemIds = unique(group.itemIds).filter((id) => remainingItemIds.has(id));
    if (itemIds.length < 2) return [];
    return [{ ...group, itemIds, anchorItemId: itemIds.includes(group.anchorItemId) ? group.anchorItemId : itemIds[0]! }];
  });
  return next.length ? next : undefined;
}

export function setLinkGroup(
  state: TimelineState,
  input: { id: string; itemIds: readonly string[]; anchorItemId?: string; mode: TimelineLinkMode },
): TimelineState {
  const existingIds = new Set(state.items.map((item) => item.id));
  const itemIds = unique(input.itemIds).filter((id) => existingIds.has(id));
  if (itemIds.length < 2) return state;
  const anchorItemId = input.anchorItemId && itemIds.includes(input.anchorItemId)
    ? input.anchorItemId
    : itemIds[0]!;
  const withoutMembers = (state.linkGroups ?? []).flatMap((group) => {
    if (group.mode !== input.mode && group.id !== input.id) return [group];
    const kept = group.itemIds.filter((id) => !itemIds.includes(id));
    if (kept.length < 2 || group.id === input.id) return [];
    return [{ ...group, itemIds: kept, anchorItemId: kept.includes(group.anchorItemId) ? group.anchorItemId : kept[0]! }];
  });
  return {
    ...state,
    linkGroups: [...withoutMembers, { id: input.id, itemIds, anchorItemId, mode: input.mode }],
  };
}

export function unlinkItems(
  state: TimelineState,
  itemIds: readonly string[],
  mode?: TimelineLinkMode,
): TimelineState {
  const removed = new Set(itemIds);
  const next = (state.linkGroups ?? []).flatMap((group) => {
    if (mode && group.mode !== mode) return [group];
    const kept = group.itemIds.filter((id) => !removed.has(id));
    if (kept.length < 2) return [];
    return [{ ...group, itemIds: kept, anchorItemId: kept.includes(group.anchorItemId) ? group.anchorItemId : kept[0]! }];
  });
  if (next.length === (state.linkGroups ?? []).length
    && next.every((group, index) => group === state.linkGroups?.[index])) return state;
  return { ...state, linkGroups: next.length ? next : undefined };
}

function locked(state: TimelineState, ids: ReadonlySet<string>, destinationTrack?: TrackId): boolean {
  if (destinationTrack && state.tracks?.[destinationTrack]?.locked) return true;
  return state.items.some((item) => ids.has(item.id) && state.tracks?.[item.track]?.locked);
}


/** Move a direct edit and every linked/sync-locked member by one shared, non-overlapping delta. */
export function moveItemWithGroups(
  state: TimelineState,
  id: string,
  nextStartFrame: number,
  destinationTrack?: TrackId,
  startTick?: string,
): TimelineState {
  const target = state.items.find((item) => item.id === id);
  if (!target) return state;
  const ids = new Set(moveLockedItemIds(state, [id]));
  if (locked(state, ids, destinationTrack)) return state;
  const requestedDelta = nextStartFrame - target.startFrame;
  const rate = frameRateFromFps(state.fps), origin = itemTickWindow(target, rate).start;
  const tickDelta = startTick === undefined
    ? framePositionToTick(requestedDelta, rate) : parseTickString(startTick) - origin;
  if (tickDelta === 0n && (!destinationTrack || destinationTrack === target.track)) return state;
  const moving = state.items
    .filter((item) => ids.has(item.id))
    .map((item) => item.id === id && destinationTrack ? { ...item, track: destinationTrack } : item);
  if (startTick !== undefined || !Number.isInteger(requestedDelta)) {
    const replacements = new Map<string, TimelineItem>();
    for (const item of moving) {
      const w = itemTickWindow(item, rate);
      if (w.start + tickDelta < 0n) return state;
      replacements.set(item.id, { ...item, ...timingPatch(w.start + tickDelta, w.duration, w.source, rate) });
    }
    // The reducer's exact overlap guard rejects the complete linked edit atomically.
    return { ...state, items: state.items.map(item => replacements.get(item.id) ?? item) };
  }
  const delta = clampMoveDeltaToTrackGaps(state, moving, ids, requestedDelta);
  if (delta === null) return state;
  // Fully clamped away with no track change = no-op: return the original state
  // so the rejected nudge does not pollute the undo history.
  if (delta === 0 && (!destinationTrack || destinationTrack === target.track)) return state;
  const replacements = new Map(moving.map((item) => [
    item.id,
    { ...item, startFrame: item.startFrame + delta },
  ]));
  return {
    ...state,
    items: state.items.map((item) => replacements.get(item.id) ?? item),
  };
}

/**
 * Apply a trim to linked members using source-domain math. The direct clip's
 * source delta is converted back to timeline time before it is projected into
 * each follower's source rate, so mixed playback rates do not drift.
 */
export function retimeItemWithGroups(
  state: TimelineState,
  id: string,
  targetPatch: Pick<TimelineItem, 'startFrame' | 'durationInFrames' | 'srcInFrame'>,
): TimelineState | null {
  const target = state.items.find((item) => item.id === id);
  if (!target) return state;
  const ids = new Set(linkedItemIds(state, [id]));
  if (locked(state, ids)) return state;
  if (ids.size === 1) {
    return { ...state, items: state.items.map((item) => item.id === id ? { ...item, ...targetPatch } : item) };
  }

  const rate = frameRateFromFps(state.fps);
  const old = itemTickWindow(target, rate);
  const next = itemTickWindow({ ...target, ...targetPatch }, rate);
  const fromRate = legacyNumberRatio(target.playbackRate ?? 1);
  const replacements = new Map<string, TimelineItem>([[id, { ...target, ...targetPatch }]]);

  for (const item of state.items) {
    if (!ids.has(item.id) || item.id === id) continue;
    const w = itemTickWindow(item, rate);
    const toRate = legacyNumberRatio(item.playbackRate ?? 1);
    const d = fromRate.num * toRate.den;
    const n = (next.source - old.source) * fromRate.den * toRate.num;
    const source = w.source + floorDiv(2n * n + d, 2n * d);
    const start = w.start + next.start - old.start;
    const duration = w.duration + next.duration - old.duration;
    if (start < 0n || duration <= 0n || source < 0n) return null;
    replacements.set(item.id, { ...item, ...timingPatch(start, duration, source, rate) });
  }
  return { ...state, items: state.items.map((item) => replacements.get(item.id) ?? item) };
}

/** Expand ripple shifts across sync-lock groups; conflicting deltas reject the edit. */
export function expandSyncLockShifts<T extends bigint | number>(
  state: Pick<TimelineState, 'linkGroups'>,
  initial: ReadonlyMap<string, T>,
): Map<string, T> | null {
  const shifts = new Map(initial);
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of state.linkGroups ?? []) {
      if (group.mode !== 'sync-lock') continue;
      const deltas = [...new Set(group.itemIds.flatMap((id) => shifts.has(id) ? [shifts.get(id)!] : []))];
      if (!deltas.length) continue;
      if (deltas.length > 1) return null;
      const delta = deltas[0]!;
      for (const id of group.itemIds) {
        const current = shifts.get(id);
        if (current !== undefined && current !== delta) return null;
        if (current === undefined) {
          shifts.set(id, delta);
          changed = true;
        }
      }
    }
  }
  return shifts;
}

export function applyRippleShifts(
  state: TimelineState,
  initial: ReadonlyMap<string, number | bigint>,
  protectedIds: ReadonlySet<string> = new Set<string>(),
): TimelineState | null {
  const shifts = expandSyncLockShifts(state, initial);
  if (!shifts) return null;
  const rate = frameRateFromFps(state.fps);
  for (const item of state.items) {
    const delta = shifts.get(item.id);
    if (delta === undefined || protectedIds.has(item.id)) continue;
    if (state.tracks?.[item.track]?.locked || (typeof delta === 'bigint'
      ? itemTickWindow(item, rate).start + delta < 0n : item.startFrame + delta < 0)) return null;
  }
  if ([...protectedIds].some((id) => shifts.has(id))) return null;
  return {
    ...state,
    items: state.items.map((item) => {
      const delta = shifts.get(item.id);
      if (typeof delta === 'bigint') {
        const w = itemTickWindow(item, rate);
        return { ...item, ...timingPatch(w.start + delta, w.duration, w.source, rate) };
      }
      return delta === undefined ? item : { ...item, startFrame: item.startFrame + delta };
    }),
  };
}

/** Remove linked members together and propagate ripple deltas through sync locks. */
export function removeItemsWithGroups(
  state: TimelineState,
  seedIds: readonly string[],
  ripple = false,
): TimelineState {
  const removeIds = new Set(linkedItemIds(state, seedIds));
  const removed = state.items.filter((item) => removeIds.has(item.id));
  if (!removed.length || removed.some((item) => state.tracks?.[item.track]?.locked)) return state;

  let next: TimelineState = { ...state, items: state.items.filter((item) => !removeIds.has(item.id)) };
  if (ripple) {
    const baseShifts = new Map<string, bigint>(), rate = frameRateFromFps(state.fps);
    for (const gone of removed) {
      const w = itemTickWindow(gone, rate);
      for (const item of state.items) {
        if (removeIds.has(item.id) || item.track !== gone.track || itemTickWindow(item, rate).start < w.end) continue;
        baseShifts.set(item.id, (baseShifts.get(item.id) ?? 0n) - w.duration);
      }
    }
    const shifted = applyRippleShifts(next, baseShifts);
    if (!shifted) return state;
    next = shifted;
  }
  const remainingIds = new Set(next.items.map((item) => item.id));
  const selectedIds = (state.selectedIds ?? (state.selectedId ? [state.selectedId] : []))
    .filter((id) => remainingIds.has(id));
  return reconcileTimelineCaptionReferences({
    ...next,
    transitions: (state.transitions ?? []).filter((transition) =>
      !removeIds.has(transition.incomingItemId) && !removeIds.has(transition.outgoingItemId)),
    linkGroups: maintainLinkGroups(state.linkGroups, remainingIds),
    selectedIds,
    selectedId: selectedIds[selectedIds.length - 1] ?? null,
  });
}
