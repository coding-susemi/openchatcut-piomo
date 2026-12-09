import { useRenderBarSnapshot } from '../../media/segmentPreview';
import { displayOwnerAt, Need } from '../../editor/segmentModel';
import type { TimelineItem } from '../../editor/types';
import type { TimelineFrameWindow } from './timelineUtil';

export function RenderBarOverlay({ item, clipStartFrame, px, visibleWindow }: {
  item: TimelineItem; clipStartFrame: number; px: number; visibleWindow: TimelineFrameWindow;
}) {
  const state = useRenderBarSnapshot();
  if (!state) return null;
  const segments = item.kind === 'audio' ? state.model.audio : state.model.video;
  const timeline = state.project.timelines.find(t => t.id === state.timelineId);
  if (!timeline?.items.includes(item)) return null;
  return <>{segments.map(s => {
    if (!s.clipIds.includes(item.id)) return null;
    const range = s.kind === 'video' ? s.dispFrameRange : s.sampleRange.map(n => n * timeline.fps / 48000);
    const start = Math.max(range[0], visibleWindow.startFrame), end = Math.min(range[1], visibleWindow.endFrame);
    if (end <= start) return null;
    const green = state.project.colorPipeline === 'linear-f32' && s.cacheKey && state.ready.has(s.cacheKey)
      && (s.kind !== 'video' || displayOwnerAt(state.model.video, start) === s);
    const color = green ? '#37b56d' : s.need === Need.Render ? '#e25555' : s.need === Need.Realtime ? '#dbab41' : null;
    return color && <span key={s.startTick} aria-hidden style={{ position: 'absolute', top: 0, height: 2,
      left: (start - clipStartFrame) * px, width: (end - start) * px, background: color, pointerEvents: 'none', zIndex: 1 }} />;
  })}</>;
}
