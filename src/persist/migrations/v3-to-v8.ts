import { PROJECT_TIMEBASE } from '../../../shared/project-version.js';
import type { Timeline, TimelineItem } from '../../editor/types.js';
import { itemTickWindow, timingPatch } from '../../editor/reducerTickTiming.js';
import { frameRateFromFps, parseTickString } from '../../editor/ticks.js';
import { isProjectShape } from './normalize.js';
import type { ProjectMigrationStep } from './types.js';

export function v8Timeline(tl: Timeline, strict = false): Timeline {
  const rate = frameRateFromFps(tl.fps);
  function convert(item: TimelineItem): TimelineItem {
    if (strict) for (const field of ['startTick', 'durationTicks', 'srcInTick'] as const) parseTickString(item[field]);
    if (item.speedSpanTicks !== undefined) parseTickString(item.speedSpanTicks);
    if (item.sourceSampleRateHz !== undefined && (!Number.isSafeInteger(item.sourceSampleRateHz) || item.sourceSampleRateHz < 1)) {
      throw new RangeError('Invalid source sample rate');
    }
    const w = itemTickWindow(item, rate);
    const { srcInFrame, ...patch } = timingPatch(w.start, w.duration, w.source, rate);
    return { ...item, ...patch, ...(w.source || item.srcInFrame !== undefined ? { srcInFrame } : {}) };
  }
  return { ...tl, items: tl.items.map(convert), ...(tl.multicamGroups ? {
    multicamGroups: tl.multicamGroups.map(group => ({ ...group, angles: group.angles.map(angle => ({ ...angle, source: convert(angle.source) })) })),
  } : {}) };
}

export const v3ToV8: ProjectMigrationStep = {
  fromVersion: 3, toVersion: 8, id: 'v3-to-v8',
  migrate(value) {
    if (!isProjectShape(value)) throw new Error('Invalid V3');
    return { ...value, version: 8, timebase: PROJECT_TIMEBASE, timelines: value.timelines.map(tl => v8Timeline(tl)) };
  },
};
