import { memo, type RefObject } from 'react';
import { Player, type PlayerRef } from '@remotion/player';
import { TimelineComposition, type TimelineCompositionProps } from '../../editor/TimelineComposition';
import { PREVIEW_SHARED_AUDIO_TAGS } from '../previewAudioPool';
import { PreviewSourceBoundary } from './PreviewSourceBoundary';

function PreviewComposition(props: TimelineCompositionProps & { sourceKey?: string }) {
  return <PreviewSourceBoundary sourceKey={props.sourceKey}><TimelineComposition {...props} /></PreviewSourceBoundary>;
}

interface PreviewPlayerSurfaceProps {
  playerRef: RefObject<PlayerRef | null>;
  inputProps: TimelineCompositionProps;
  durationInFrames: number;
  fps: number;
  compositionWidth: number;
  compositionHeight: number;
  fullscreen: boolean;
}

export const PreviewPlayerSurface = memo(function PreviewPlayerSurface({
  playerRef,
  inputProps,
  durationInFrames,
  fps,
  compositionWidth,
  compositionHeight,
  fullscreen,
}: PreviewPlayerSurfaceProps) {
  return (
    <Player
      ref={playerRef}
      component={PreviewComposition}
      inputProps={inputProps}
      durationInFrames={durationInFrames}
      fps={fps}
      compositionWidth={compositionWidth}
      compositionHeight={compositionHeight}
      numberOfSharedAudioTags={PREVIEW_SHARED_AUDIO_TAGS}
      style={{ width: '100%', height: '100%', backgroundColor: fullscreen ? '#000' : undefined }}
      controls={fullscreen}
      clickToPlay={fullscreen}
      spaceKeyToPlayOrPause={false}
      acknowledgeRemotionLicense
    />
  );
});
