import assert from 'node:assert/strict';
import { projectContentStable, timelineContentStable } from './selectionStable';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';
import type { ProjectDoc, Timeline, TimelineItem } from './types';

const item = (id: string): TimelineItem => ({
  id,
  track: 'V1',
  startFrame: 0,
  durationInFrames: 30,
  name: id,
  kind: 'text',
  props: { text: id },
});

const timeline = (id: string, selectedId: string | null): Timeline => ({
  id,
  name: id,
  order: 0,
  fps: 30,
  width: 1920,
  height: 1080,
  items: [item('a'), item('b')],
  selectedId,
  selectedIds: selectedId ? [selectedId] : [],
});

const emptyAssets: ProjectDoc['assets'] = [];
const emptyFolders: ProjectDoc['mediaFolders'] = [];
const doc = (timelines: Timeline[], assets: ProjectDoc['assets'] = emptyAssets): ProjectDoc => ({
  version: CURRENT_PROJECT_VERSION,
  assets,
  mediaFolders: emptyFolders,
  timelines,
  activeTimelineId: timelines[0]!.id,
});

const t1 = timeline('tl_1', null);
const t2 = timeline('tl_2', null);
const base = doc([t1, t2]);

assert.equal(timelineContentStable(t1, { ...t1, selectedId: 'a', selectedIds: ['a'] }), true);
assert.equal(timelineContentStable({ ...t1, selectedId: 'a' }, { ...t1, selectedId: 'b' }), true);
assert.equal(timelineContentStable(t1, t2), false);

const selected = doc([{ ...t1, selectedId: 'a', selectedIds: ['a'] }, t2]);
assert.equal(projectContentStable(base, selected), true);
assert.equal(projectContentStable(selected, base), true);

const selectionOnLowest = doc([t1, { ...t2, selectedId: 'b', selectedIds: ['b'] }]);
assert.equal(projectContentStable(base, selectionOnLowest), true);

const editedTimeline = { ...selected.timelines[0]!, items: [item('a'), { ...item('b'), startFrame: 30 }] };
assert.equal(projectContentStable(selected, doc([editedTimeline, t2])), false);

const asset = { id: 'asset_1', name: 'x', kind: 'image' as const, src: '/media/x.png', durationInFrames: 1 };
assert.equal(projectContentStable(selected, { ...selected, assets: [asset] }), false);
assert.equal(projectContentStable(selected, { ...selected, activeTimelineId: 'tl_2' }), false);

assert.equal(projectContentStable(selected, {
  ...selected,
  timelines: [{ ...selected.timelines[0]!, captionTracks: [] } as Timeline, t2],
}), false);

assert.equal(timelineContentStable(
  { ...t1 },
  { ...t1, futureField: 1 } as Timeline,
), false);

assert.equal(timelineContentStable(t1, t1), true);
assert.equal(projectContentStable(base, base), true);

console.log('selectionStable.verify: ok');
