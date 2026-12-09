import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { PreviewPanel } from '../../src/components/PreviewPanel';
import type { SegmentProject } from '../../src/editor/segmentModel';
import { frameRateFromFps, frameToTick, TICKS_PER_SECOND } from '../../src/editor/ticks';
import { timingPatch } from '../../src/editor/reducerTickTiming';
import { createRef } from 'react';
import type { PlayerRef } from '@remotion/player';
import { useRenderBarSnapshot } from '../../src/media/segmentPreview';
import { RenderBarOverlay } from '../../src/components/timeline/RenderBarOverlay';
import { PreviewPlayerSurface } from '../../src/components/preview/PreviewPlayerSurface';
import { collectExportMediaPlan, immutableExportSnapshot } from '../../src/export/exportMediaPlan';
import { readPlayerPcm, readReferencePcm } from './player-pcm.qa';

const ref = createRef<PlayerRef>();
const rate = frameRateFromFps(30), F = frameToTick(1n, rate), S = TICKS_PER_SECOND / 48000n;
const makeDoc = (color: string): SegmentProject => ({
  version: 8, colorPipeline: 'linear-f32', activeTimelineId: 'root', mediaFolders: [], assets: [],
  timelines: [{ id: 'root', name: 'root', order: 0, items: [
    { id: 'left', track: 'V2', kind: 'solid', name: 'left', props: { color },
      ...timingPatch(0n, F + S, 0n, rate), durationInFrames: 2 },
    { id: 'right', track: 'V1', kind: 'solid', name: 'right', props: { color: '#808080' },
      ...timingPatch(F + S, F - S, 0n, rate) },
  ], trackOrder: ['V2', 'V1'], fps: 30, width: 64, height: 64, selectedId: null }],
});
const original = makeDoc('#ffffff'), edited = makeDoc('#000000');
const legacy = makeDoc('#d12d64');
legacy.colorPipeline = 'srgb-legacy';
legacy.timelines[0].items[0].transform = { scale: 0.6 };
const costly = makeDoc('white');
costly.colorPipeline = 'srgb-legacy';
Object.assign(costly.timelines[0].items[0], { width: 16384, height: 16384 });
costly.timelines[0].items.push({ id: 'native', name: 'native', kind: 'video', track: 'V1',
  src: '/native.mp4', sourceAssetId: 'master', width: 64, height: 64, ...timingPatch(90n * F, 2n * F, 0n, rate) });
costly.assets = [{ id: 'master', name: 'master', kind: 'video', src: '/native.mp4', width: 64, height: 64,
  durationInFrames: 2, sourceTimecode: { frameCount: 0, dropFrame: false, frameRate: { numerator: 30, denominator: 1 } } }];
const baselineRef = createRef<PlayerRef>();
const soundDoc = (offset: number) => {
  const fps = 30000 / 1001, rate = frameRateFromFps(fps), period = frameToTick(1n, rate);
  return { ...original, timelines: [{ ...original.timelines[0], fps, trackOrder: ['V1', 'A1'],
    items: [{ id: 'tone', kind: 'audio' as const, name: 'tone', track: 'A1', src: '/tone.wav', fadeInFrames: 2,
      ...timingPatch(BigInt(offset) * period, 3n * period, 0n, rate) }] }] };
};
function Fixture() {
  const [project, change] = useState(original);
  const [baseline, setBaseline] = useState(false);
  const model = useRenderBarSnapshot(), state = project.timelines[0];
  useEffect(() => {
    Object.assign(window, {
      qaReady: !!model?.ready.size && model.project.timelines[0].items === state.items,
      qaPictureSrc: model?.ready.get(model.model.video[0]?.cacheKey ?? ''),
      qaNativeNeed: model?.model.video.find(s => s.clipIds.includes('native'))?.need,
      qaEdit: () => change(edited), qaUndo: () => change(original),
      qaLegacy: () => change(legacy), qaCostly: () => change(costly),
      qaBaseline: (show: boolean) => setBaseline(show),
      qaSeek: (n: number) => (baseline ? baselineRef : ref).current!.seekTo(n),
      qaPcm: readPlayerPcm, qaReferencePcm: readReferencePcm,
      qaExport: () => ({ refs: collectExportMediaPlan(immutableExportSnapshot(project)).references.map(r => r.source),
        preview: [...(model?.ready.values() ?? [])] }),
      qaSound: (offset: number) => change(soundDoc(offset)),
      qaSelect: () => change({ ...project, timelines: [{ ...state, selectedId: 'left', selectedIds: ['left'] }] }),
      qaSoundReady: model?.project.timelines[0].items === state.items && model.model.audio.length === 2 && model.ready.size === 2,
    });
  }, [model, project, state, baseline]);
  return <>
    {baseline ? <div className="qa-baseline" style={{ width: 240, height: 240 }}><PreviewPlayerSurface playerRef={baselineRef}
      inputProps={{ state, project, timelineId: state.id }} compositionWidth={state.width} compositionHeight={state.height}
      fps={state.fps} durationInFrames={30} fullscreen={false} /></div>
      : <PreviewPanel state={state} project={project} projectId="qa" timelineId="root" playerRef={ref}
        selectedItem={null} reviewState={state} inspectorOpen={false} onToggleInspector={() => {}} onImport={async () => {}} />}
    {state.items.map(item => <div id={'bar-' + item.id} key={item.id}><RenderBarOverlay item={item} px={5}
      clipStartFrame={item.startFrame} visibleWindow={{ startFrame: 0, endFrame: 120 }} /></div>)}
  </>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
