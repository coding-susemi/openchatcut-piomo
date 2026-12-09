import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Player, Thumbnail, type CallbackListener, type PlayerRef } from '@remotion/player';
import { Html5Video, Sequence, useCurrentFrame } from 'remotion';
import { PREVIEW_SHARED_AUDIO_TAGS } from './previewAudioPool';
import { cachedPictureAt, useSegmentPreview, type SegmentSnapshot } from '../media/segmentPreview';
import { timingPatch } from '../editor/reducerTickTiming';
import { frameRateFromFps } from '../editor/ticks';
import { AudioClip } from '../editor/TimelineMediaLayer';
import { theme, themeAlpha } from '../theme';
import { TimelineComposition, type TimelineCompositionProps } from '../editor/TimelineComposition';
import type { SelectedPreviewStatus, SelectedPreviewStatusListener } from '../gl/previewAdapter';
import {
  captionTrackEntries,
  isAudioTransition,
  type ProjectDoc,
  type ClipTransform,
  type KeyframeProp,
  type TimelineItem,
  type TimelineState,
  type TrackId,
} from '../editor/types';
import { useSelectionRefMode } from '../agent/selection-refs';
import { RegionPickOverlay } from './preview/RegionPickOverlay';
import { CaptionPreviewEditor } from '../captions/CaptionPreviewEditor';
import type { CaptionSelectionRef } from '../captions/captionSelection';
import type { CaptionsData } from '../captions/types';
import {
  onCaptionStylePointerDrop,
  type CaptionStyleDragPayload,
} from '../captions/captionStyleDrag';
import { appendDroppedManualCaption } from '../captions/manualCaptions';
import { Icon } from './icons';
import { useT } from '../i18n/locale';
import { ReviewCommentsButton, type ReviewOpenRequest } from '../review/ReviewCommentsButton';
import { handlePreviewVideoError, usePreviewProjectDoc } from '../media/previewMedia';
import { useContentStableProject, useContentStableTimeline } from '../editor/selectionStable';
import { PreviewPlayerSurface } from './preview/PreviewPlayerSurface';
import { PreviewSourceBoundary } from './preview/PreviewSourceBoundary';
import { PreviewSourceToggle } from './preview/PreviewSourceToggle';
import { useVisibleMediaLoading } from './preview/useVisibleMediaLoading';
import type { SlipPreview } from '../editor/slip';
import { SlipTwoUpPreview } from './SlipTwoUpPreview';
import { SafeZoneOverlay } from './SafeZoneOverlay';
import { PreviewTransformOverlay } from './preview/PreviewTransformOverlay';
import { fitPreviewCanvasSize, previewPaddedClientSize, previewStageContentSize, type PreviewCanvasSize } from './preview/previewCanvasGeometry';

function previewStatusKey(status: Pick<SelectedPreviewStatus, 'kind' | 'targetId'>): string {
  return `${status.kind}\u0000${status.targetId}`;
}

interface PreviewPanelProps {
  state: TimelineState;
  project: ProjectDoc;
  playerRef: RefObject<PlayerRef | null>;
  onImport: (file: File) => Promise<void>;
  offlineSrcs?: ReadonlySet<string>;
  /** Direct editing of canvas captions (check box + floating toolbar). If it has not been transmitted (such as proposal preview status), it is read-only. */
  onUpdateCaptions?: (patch: Partial<CaptionsData>, track?: TrackId) => void;
  onSelectCaption?: (selection: CaptionSelectionRef | null) => void;
  activeCaptionSelection?: CaptionSelectionRef | null;
  onSeedChat?: (text: string) => void;
  onSelectItem?: (id: string | null) => void;
  onSetItemTransform?: (id: string, patch: ClipTransform) => void;
  onSetItemKeyframe?: (id: string, prop: KeyframeProp, localFrame: number, value: number) => void;
  onBeginHistoryGesture?: () => void;
  onEndHistoryGesture?: () => void;
  onItemPropChange?: (id: string, key: string, value: unknown) => void;
  projectId: string;
  timelineId: string;
  reviewState: TimelineState;
  selectedItem: TimelineItem | null;
  reviewRequest?: ReviewOpenRequest | null;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  selectedPreviewStatuses?: readonly SelectedPreviewStatus[];
  onSelectedPreviewStatus?: SelectedPreviewStatusListener;
  slipPreview?: SlipPreview | null;
  hoverPreviewFrame?: number | null;
}

type CachedPlaybackProps = TimelineCompositionProps & { segments: SegmentSnapshot | null; sourceKey?: string };
function CachedPlayback(props: CachedPlaybackProps) {
  return <PreviewSourceBoundary sourceKey={props.sourceKey}><CachedPlaybackContent {...props} /></PreviewSourceBoundary>;
}
function CachedPlaybackContent(props: CachedPlaybackProps) {
  const frame = useCurrentFrame();
  const [failed, setFailed] = useState<string | null>(null);
  const hit = cachedPictureAt(props.segments, frame);
  const audio = useMemo(() => {
    const snapshot = props.segments;
    if (!snapshot) return null;
    const items: TimelineItem[] = [];
    for (const s of snapshot.model.audio) {
      if (!s.outputSampleCount) continue;
      const src = s.cacheKey && snapshot.ready.get(s.cacheKey);
      if (!src) return null;
      items.push({ id: `audio-${s.startTick}`, kind: 'audio', track: 'A1', name: 'Preview mix',
        src, ...timingPatch(BigInt(s.startTick), BigInt(s.endTick) - BigInt(s.startTick), 0n, frameRateFromFps(props.state.fps)) });
    }
    return items;
  }, [props.segments, props.state.fps]);
  // Keep the mix mounted across picture boundaries. A live split frame must
  // not interrupt a WAV or start a second copy of its samples.
  const picture = hit && hit.src !== failed ? hit : null;
  return <>
    {(!picture || !audio) && <TimelineComposition {...props} forceMuted={!!audio} />}
    {picture && <Sequence from={picture.owner.dispFrameRange[0]}
      durationInFrames={picture.owner.dispFrameRange[1] - picture.owner.dispFrameRange[0]} key={picture.src}>
      <Html5Video src={picture.src} trimBefore={picture.owner.dispFrameRange[0] - picture.owner.decodeFrameRange[0]} muted
        onError={() => setFailed(picture.src)} style={{ width: '100%', height: '100%' }} />
    </Sequence>}
    {audio?.map(item => <AudioClip key={item.id} item={item} fps={props.state.fps} muted={false}
      premountFor={Math.ceil(props.state.fps)} browserRenderer={false} gainAt={() => 1} />)}
  </>;
}

export const PreviewPanel = memo(function PreviewPanel({
  state, project, playerRef, onImport, offlineSrcs, onUpdateCaptions, onSelectCaption, activeCaptionSelection, onSeedChat,
  onSelectItem, onSetItemTransform, onSetItemKeyframe, onBeginHistoryGesture, onEndHistoryGesture,
  onItemPropChange,
  projectId, timelineId, reviewState, selectedItem, reviewRequest, inspectorOpen, onToggleInspector,
  selectedPreviewStatuses, onSelectedPreviewStatus, slipPreview,
  hoverPreviewFrame = null,
}: PreviewPanelProps) {
  const t = useT();
  const stableProject = useContentStableProject(project);
  const stableState = useContentStableTimeline(state);
  const renderProject = useMemo<ProjectDoc>(() => ({
    ...stableProject,
    timelines: stableProject.timelines.map((timeline) => timeline.id === timelineId
      ? { ...timeline, ...stableState, id: timeline.id, name: timeline.name, order: timeline.order }
      : timeline),
  }), [stableProject, stableState, timelineId]);
  const preview = usePreviewProjectDoc(renderProject, timelineId);
  const duration = preview.plan.durationInFrames;
  const segments = useSegmentPreview(renderProject, timelineId, duration);
  const statusListenerRef = useRef(onSelectedPreviewStatus);
  useLayoutEffect(() => {
    statusListenerRef.current = onSelectedPreviewStatus;
  }, [onSelectedPreviewStatus]);
  const stableStatusListener = useCallback<SelectedPreviewStatusListener>((status) => {
    statusListenerRef.current?.(status);
  }, []);
  const selectionAffectsPlayer = useMemo(() => {
    if (!selectedItem) return false;
    if ((selectedItem.effects?.length ?? 0) > 0) return true;
    return (state.transitions ?? []).some((transition) => transition.enabled !== false
      && !isAudioTransition(transition.type)
      && transition.incomingItemId === selectedItem.id);
  }, [selectedItem, state.transitions]);
  const playerSelectedItemId = selectionAffectsPlayer ? selectedItem?.id : undefined;
  const sourceKey = useMemo(() => JSON.stringify(preview.project.timelines
    .filter(timeline => preview.plan.timelineIds.includes(timeline.id))
    .flatMap(timeline => timeline.items.filter(i => i.kind === 'video').map(i => i.src))),
  [preview.project, preview.plan]);
  const playerInputProps = useMemo(() => ({
    sourceKey,
    state: preview.state,
    project: preview.project,
    timelineId,
    ...(playerSelectedItemId ? { selectedItemId: playerSelectedItemId } : {}),
    onSelectedPreviewStatus: stableStatusListener,
  }), [sourceKey, preview.state, preview.project, timelineId, playerSelectedItemId, stableStatusListener]);
  const thumbnailInputProps = useMemo(() => ({
    state: preview.state,
    project: preview.project,
    timelineId,
  }), [preview.state, preview.project, timelineId]);
  const inputRef = useRef<HTMLInputElement>(null);
  const videoBoxRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<PreviewCanvasSize>({ width: 0, height: 0 });
  const [busy, setBusy] = useState(false);
  const [showSafe, setShowSafe] = useState(false);
  const [autoEditCaption, setAutoEditCaption] = useState<{ trackId: TrackId; laneId: string } | null>(null);
  // Expose Player during full screen preview (` shortcut key/timeline toolbar button to make Player full screen)
  // Comes with a control bar; the editing state still uses the timeline transport, and does not display dual sets of controls.
  // Must listen to Remotion's own fullscreenchange: it walks the webkit legacy API in Chrome,
  // The document standard event is not guaranteed to be triggered, the SDK emitter is the real source.
  const [fullscreen, setFullscreen] = useState(false);
  const transformApi = onSelectItem && onSetItemTransform && onSetItemKeyframe
    && onBeginHistoryGesture && onEndHistoryGesture
    ? {
      onSelectItem,
      onSetItemTransform,
      onSetItemKeyframe,
      onBeginHistoryGesture,
      onEndHistoryGesture,
      onItemPropChange,
      onSeedChat,
    }
    : null;
  const hasItems = state.items.length > 0;
  const previewCanvasSize = fitPreviewCanvasSize(stageSize, {
    width: state.width,
    height: state.height,
  });
  const failedProxies = preview.proxies.filter(({ proxy }) => proxy.status === 'failed');
  const pendingProxies = preview.proxies.filter(({ proxy }) => proxy.status === 'loading').length;
  const shaderFallbacks = useMemo(
    () => (selectedPreviewStatuses ?? []).filter((status) => status.phase === 'fallback'),
    [selectedPreviewStatuses],
  );
  const durableShaderFallback = shaderFallbacks.find((status) => status.fallbackReason !== 'media-loading');
  const mediaLoadingFallbacks = useMemo(
    () => shaderFallbacks.filter((status) => status.fallbackReason === 'media-loading'),
    [shaderFallbacks],
  );
  const mediaLoadingKeys = useMemo(
    () => mediaLoadingFallbacks.map(previewStatusKey).sort(),
    [mediaLoadingFallbacks],
  );
  const { visible: visibleMediaLoading, startedAt: mediaLoadingStartedAt } = useVisibleMediaLoading(mediaLoadingKeys);
  const visibleMediaLoadingFallback = mediaLoadingFallbacks.find((status) => {
    const key = previewStatusKey(status);
    if (!visibleMediaLoading || key !== visibleMediaLoading.key) return false;
    return mediaLoadingStartedAt.get(key) === visibleMediaLoading.startedAt;
  });
  const visibleShaderFallback = durableShaderFallback ?? visibleMediaLoadingFallback;
  const offlineNames = [...new Set(renderProject.timelines
    .filter((timeline) => preview.plan.timelineIds.includes(timeline.id))
    .flatMap((timeline) => timeline.items)
    .filter((item) => !!item.src && offlineSrcs?.has(item.src))
    .map((item) => item.name))];
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    const onChange: CallbackListener<'fullscreenchange'> = (e) => setFullscreen(e.detail.isFullscreen);
    player.addEventListener('fullscreenchange', onChange);
    return () => player.removeEventListener('fullscreenchange', onChange);
  }, [playerRef, hasItems]);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return undefined;
    const apply = (next: PreviewCanvasSize) => {
      setStageSize((current) => (
        current.width === next.width && current.height === next.height ? current : next
      ));
    };
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) apply(previewStageContentSize(entry));
    });
    observer.observe(stage);
    const style = getComputedStyle(stage);
    apply(previewPaddedClientSize(
      { width: stage.clientWidth, height: stage.clientHeight },
      {
        left: Number.parseFloat(style.paddingLeft) || 0,
        right: Number.parseFloat(style.paddingRight) || 0,
        top: Number.parseFloat(style.paddingTop) || 0,
        bottom: Number.parseFloat(style.paddingBottom) || 0,
      },
    ));
    return () => observer.disconnect();
  }, []);
  // Selection mode (canvas-region-marked): drag a marquee → region reference
  const pickMode = useSelectionRefMode();
  const importFiles = async (files: FileList | File[]) => {
    if (!files.length || busy) return;
    setBusy(true);
    try { for (const file of Array.from(files)) await onImport(file); }
    finally { setBusy(false); }
  };
  const dropCaptionStyle = (payload: CaptionStyleDragPayload | null, clientX: number, clientY: number): boolean => {
    const box = videoBoxRef.current;
    const entry = captionTrackEntries(state).find(({ id }) => id === payload?.trackId);
    if (!payload || !box || !entry?.captions || !onUpdateCaptions) return false;
    const rect = box.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return false;
    const x = (clientX - rect.left) / rect.width;
    const y = (clientY - rect.top) / rect.height;
    const startMs = ((playerRef.current?.getCurrentFrame() ?? 0) / state.fps) * 1000;
    const dropped = appendDroppedManualCaption(entry.captions, state.items, payload.template, t('双击编辑字幕'), startMs, {
      anchor: 'middle-center', offsetXRatio: x - 0.5, offsetYRatio: y - 0.5,
    });
    if (!dropped) return false;
    playerRef.current?.pause();
    onUpdateCaptions(dropped.patch, payload.trackId);
    setAutoEditCaption({ trackId: payload.trackId, laneId: dropped.laneId });
    return true;
  };
  useEffect(() => onCaptionStylePointerDrop(({ payload, clientX, clientY }) => {
    dropCaptionStyle(payload, clientX, clientY);
  }));
  return (
    <section style={{ display: 'flex', flex: 1, flexDirection: 'column', background: theme.panel, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
      <div className="cc-preview-header" style={{ height: 30, padding: '0 12px', display: 'flex', alignItems: 'center', borderBottom: `0.5px solid ${theme.border}`, flexShrink: 0 }}>
        <span style={{ fontSize: 12, color: theme.text }}>{t('预览')}</span>
        {pickMode && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginLeft: 10, fontSize: 11, color: theme.accent }}>
            <Icon name="cursor" size={11} />
            {t('选择模式：在画面上拖框选区作为引用')}
          </span>
        )}
        <div className="cc-preview-header-actions" style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
          <ReviewCommentsButton
            projectId={projectId}
            timelineId={timelineId}
            state={reviewState}
            selectedItem={selectedItem}
            openRequest={reviewRequest}
            getCurrentFrame={() => playerRef.current?.getCurrentFrame() ?? 0}
            onSeek={(frame) => playerRef.current?.seekTo(frame)}
          />
          {state.items.length > 0 && (
            <PreviewSourceToggle clip={selectedItem?.kind === 'video' && selectedItem.src
              ? { id: selectedItem.id, src: selectedItem.src } : undefined} />
          )}
          {state.items.length > 0 && (
            <button type="button" onClick={() => setShowSafe((v) => !v)} aria-pressed={showSafe}
              title={t('切换标题/动作安全区参考框（竖屏成片构图辅助）')}
              style={{
                fontSize: 11, lineHeight: 1, padding: '3px 8px', borderRadius: 5, cursor: 'pointer',
                border: `0.5px solid ${theme.border}`, background: showSafe ? theme.panelAlt : 'transparent',
                color: showSafe ? theme.text : theme.textDim,
              }}>
              {t('安全框')}
            </button>
          )}
          {selectedItem && (
            <button type="button" onClick={onToggleInspector} aria-pressed={inspectorOpen}
              title={inspectorOpen ? t('收起属性') : t('展开属性')}
              style={{
                fontSize: 11, lineHeight: 1, padding: '3px 8px', borderRadius: 5, cursor: 'pointer',
                border: `0.5px solid ${theme.border}`, background: inspectorOpen ? theme.panelAlt : 'transparent',
                color: inspectorOpen ? theme.text : theme.textDim,
              }}>
              {t('属性')}
            </button>
          )}
        </div>
      </div>
      <div ref={stageRef} className="cc-preview-stage"
        // Suppress the browser's native <video> context menu (download / picture-in-picture
        // / loop) because the preview is a canvas, not an exposed HTML5 video element.
        onContextMenu={(event) => event.preventDefault()}
        onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }}
        onDrop={(event) => { event.preventDefault(); void importFiles(event.dataTransfer.files); }}>
        {state.items.length === 0 ? (
          <>
            <input ref={inputRef} type="file" accept="video/*,image/*,audio/*" multiple hidden onChange={(event) => { if (event.target.files) void importFiles(event.target.files); event.target.value = ''; }} />
            <button className="cc-preview-empty" disabled={busy} onClick={() => inputRef.current?.click()}>
              <Icon name="upload" size={24} />
              <span>{busy ? t('正在导入媒体…') : t('拖拽媒体到这里')}</span>
            </button>
          </>
        ) : (
          // Wrapper carries the sizing so the safe-zone overlay lines up exactly
          // on the video rect (Player fills the wrapper).
          <div ref={videoBoxRef} className="cc-preview-canvas" style={{
            position: 'relative',
            width: previewCanvasSize.width || (state.width >= state.height ? '100%' : 'auto'),
            height: previewCanvasSize.height || (state.width >= state.height ? 'auto' : '100%'),
            aspectRatio: `${state.width} / ${state.height}`,
          }} onErrorCapture={(event) => {
            if (!(event.target instanceof HTMLVideoElement)) return;
            const failedUrl = event.target.currentSrc || event.target.src;
            handlePreviewVideoError(preview.proxies, failedUrl, window.location.href);
          }}>
            {('colorPipeline' in renderProject && renderProject.colorPipeline === 'linear-f32') ? <Player
              ref={playerRef} component={CachedPlayback} inputProps={{ ...playerInputProps, segments }}
              durationInFrames={duration} fps={state.fps} compositionWidth={state.width} compositionHeight={state.height}
              numberOfSharedAudioTags={PREVIEW_SHARED_AUDIO_TAGS} controls={fullscreen} clickToPlay={fullscreen}
              spaceKeyToPlayOrPause={false} acknowledgeRemotionLicense
              style={{ width: '100%', height: '100%', backgroundColor: fullscreen ? '#000' : undefined }}
            /> : <PreviewPlayerSurface
              playerRef={playerRef}
              inputProps={playerInputProps}
              durationInFrames={duration}
              fps={preview.state.fps}
              compositionWidth={preview.state.width}
              compositionHeight={preview.state.height}
              fullscreen={fullscreen}
            />}
            {!fullscreen && hoverPreviewFrame !== null && (
              <div className="cc-preview-hover-frame" aria-label={t('时间线悬停预览')}>
                <Thumbnail
                  key={sourceKey}
                  component={TimelineComposition}
                  inputProps={thumbnailInputProps}
                  frameToDisplay={hoverPreviewFrame}
                  durationInFrames={duration}
                  fps={state.fps}
                  compositionWidth={state.width}
                  compositionHeight={state.height}
                  style={{ display: 'block', width: '100%', aspectRatio: `${state.width} / ${state.height}` }}
                />
              </div>
            )}
            {slipPreview && <SlipTwoUpPreview preview={slipPreview} />}
            {offlineNames.length > 0 && (
              <div role="status" style={{
                position: 'absolute', top: 8, left: 8, right: 8, zIndex: 12,
                padding: '6px 10px', borderRadius: 6, background: themeAlpha.shadow(0.88),
                border: `1px solid ${theme.accent}`, color: theme.text, fontSize: 11,
              }}>
                {t('离线素材：{list}', { list: offlineNames.join('、') })}
              </div>
            )}
            {(pendingProxies > 0 || failedProxies.length > 0) && (
              <div role="status" data-preview-source-status={failedProxies.length ? 'failed' : 'loading'} style={{
                position: 'absolute', bottom: 8, left: 8, zIndex: 12,
                maxWidth: 'calc(100% - 16px)', padding: '5px 8px', borderRadius: 5,
                background: themeAlpha.shadow(0.84), color: failedProxies.length ? theme.accent : theme.textMuted,
                fontSize: 10,
              }}>
                {failedProxies.length
                  ? t('流畅预览暂不可用，已自动使用原画质播放（画面正常，不影响导出）')
                  : t('正在准备流畅预览…')}
              </div>
            )}
            {visibleShaderFallback && (
              <div role="status" aria-live="polite" style={{
                position: 'absolute', bottom: 8, right: 8, zIndex: 12,
                maxWidth: 'calc(100% - 16px)', padding: '5px 8px', borderRadius: 4,
                border: `0.5px solid ${theme.accent}`, background: themeAlpha.shadow(0.88),
                color: theme.text, fontSize: 10,
              }}>
                {visibleShaderFallback.fallbackReason === 'media-loading'
                  ? t('正在加载效果预览；暂时显示回退画面')
                  : visibleShaderFallback.adapter === 'css-transition'
                    ? t('着色器预览已回退为 CSS 近似；当前画面不代表导出效果')
                    : t('着色器预览不可用；当前显示未处理源画面')}
              </div>
            )}
            {showSafe && <SafeZoneOverlay />}
            {pickMode && <RegionPickOverlay state={state} playerRef={playerRef} />}
            {!pickMode && !fullscreen && transformApi && (
              <PreviewTransformOverlay state={state} playerRef={playerRef} {...transformApi} />
            )}
            {!pickMode && !fullscreen && onUpdateCaptions && captionTrackEntries(state).map(({ id, captions }) => captions?.enabled ? (
              <CaptionPreviewEditor
                key={id}
                trackId={id}
                state={state}
                captions={captions}
                playerRef={playerRef}
                onUpdateCaptions={(patch) => onUpdateCaptions(patch, id)}
                onSelectCaption={onSelectCaption}
                activeSelection={activeCaptionSelection}
                onSeedChat={onSeedChat}
                autoEditLaneId={autoEditCaption?.trackId === id ? autoEditCaption.laneId : undefined}
                onAutoEditHandled={() => setAutoEditCaption(null)}
              />
            ) : null)}
          </div>
        )}
      </div>
    </section>
  );
});
