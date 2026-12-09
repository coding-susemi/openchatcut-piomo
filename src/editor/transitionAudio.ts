import { isAudioTransition } from './types';
import type { TimelineItem, TransitionItem } from './types';
import { sourceFrameAt } from './sourceLimit';
import { itemTickWindow } from './reducerTickTiming';
import { frameRateFromFps, legacyNumberRatio } from './ticks';

const FRAME_EPSILON = 0.01;

function canShareAudio(
  previous: TimelineItem,
  next: TimelineItem,
  audioTransitionPairs: Set<string>,
  fps?: number,
): boolean {
  const previousAudio = previous.denoisedSrc || previous.src;
  const nextAudio = next.denoisedSrc || next.src;
  if (!previousAudio || previousAudio !== nextAudio || previous.track !== next.track) return false;
  if ((previous.denoisedSrc || next.denoisedSrc)
    && (previous.src !== next.src
      || (previous.denoiseStrength ?? 100) !== (next.denoiseStrength ?? 100))) return false;
  if (audioTransitionPairs.has(`${previous.id}:${next.id}`)) return false;
  if (fps !== undefined) {
    const rate = frameRateFromFps(fps);
    const a = itemTickWindow(previous, rate), b = itemTickWindow(next, rate);
    const speed = legacyNumberRatio(previous.playbackRate ?? 1);
    return a.end === b.start && (previous.playbackRate ?? 1) === (next.playbackRate ?? 1)
      && (b.source - a.source) * speed.den === a.duration * speed.num
      && previous.sourceSampleRateHz === next.sourceSampleRateHz;
  }
  if (previous.startFrame + previous.durationInFrames !== next.startFrame) return false;
  if (Math.abs((previous.playbackRate ?? 1) - (next.playbackRate ?? 1)) > FRAME_EPSILON) return false;
  return Math.abs(sourceFrameAt(previous, previous.durationInFrames) - sourceFrameAt(next, 0)) <= FRAME_EPSILON;
}

function videoGroups(
  items: TimelineItem[],
  transitions?: TransitionItem[],
  fps?: number,
): TimelineItem[][] {
  const audioTransitionPairs = new Set((transitions ?? [])
    .filter((transition) => transition.enabled !== false && isAudioTransition(transition.type))
    .map((transition) => `${transition.outgoingItemId}:${transition.incomingItemId}`));
  const videos = items
    .filter((item) => item.kind === 'video' && !!item.src)
    .sort((a, b) => a.track.localeCompare(b.track) || a.startFrame - b.startFrame);
  const groups: TimelineItem[][] = [];
  for (const item of videos) {
    const group = groups.at(-1);
    if (group?.length && canShareAudio(group.at(-1)!, item, audioTransitionPairs, fps)) group.push(item);
    else groups.push([item]);
  }
  return groups.filter((group) => group.length > 1);
}

export const legacyVisualVideoGroups = (items: TimelineItem[], transitions?: TransitionItem[]) =>
  videoGroups(items, transitions);
export const continuousVideoAudioGroups = (items: TimelineItem[], transitions?: TransitionItem[], fps = 30) =>
  videoGroups(items, transitions, fps);

/** The picture runs on the first clip's clock even when a nearly equal rate
 * on a later clip requires its audio to be scheduled separately. */
export function sharedVisualDecoder(first: TimelineItem) {
  return { src: first.src!, trimBefore: first.srcInFrame ?? 0, playbackRate: first.playbackRate ?? 1, muted: true, volume: 0 };
}

/** Whether a clip can join a shared-visual group: one decoder element plays
 *  the consecutive same-source run. Any per-clip rendering concern (GL effect,
 *  background fill, transition extension/entrance, denoise, animated
 *  transform/keyframes/zoom, filters) keeps the clip on its own element. */
export function shareableVisualItem(input: {
  item: TimelineItem;
  hasBackgroundFill: boolean;
  hasExtendBefore: boolean;
  hasExtendAfter: boolean;
  hasEntrance: boolean;
  hasGlEffect: boolean;
}): boolean {
  const { item } = input;
  return item.kind === 'video'
    && !!item.src
    && !item.denoisedSrc
    && !input.hasGlEffect
    && !input.hasBackgroundFill
    && !input.hasExtendBefore
    && !input.hasExtendAfter
    && !input.hasEntrance
    && !item.transform
    && !item.keyframes
    && !item.filters;
}
