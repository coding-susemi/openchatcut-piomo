import { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { PlayerRef } from '@remotion/player';
import { PreviewPanel } from '../../src/components/PreviewPanel';
import type { ProjectDoc, Timeline } from '../../src/editor/types';

const root = createRoot(document.getElementById('root')!);
const ref = createRef<PlayerRef>();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const errors: string[] = [];
window.addEventListener('error', e => errors.push(e.message));
window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));
const originalError = console.error;
console.error = (...args) => { errors.push(args.map(String).join(' ')); originalError(...args); };
const check = (ok: unknown, message: string) => { if (!ok) throw Error(message); };
async function until(test: () => unknown, label: string) {
  for (let n = 0; n < 300; n++) { if (test()) return; await sleep(50); }
  throw Error(`Timed out: ${label}; ${document.body.innerText}; ${errors.join('; ')}`);
}
const canvas = () => document.querySelector('.cc-preview-canvas')!;
const loading = () => canvas()?.querySelector('[data-preview-source-status="loading"]');
function render(name: string) {
  const state: Timeline = { id: 'root', order: 0, name: 'root', width: 64, height: 64,
    fps: 24, selectedId: null, trackOrder: ['V1'], items: [{ id: 'clip', name, kind: 'video',
      track: 'V1', src: `/media/uploads/${name}`, startFrame: 0, srcInFrame: 0, durationInFrames: 48 }] };
  const project: ProjectDoc = { version: 8, activeTimelineId: state.id, timelines: [state], assets: [], mediaFolders: [] };
  root.render(<PreviewPanel state={state} project={project} projectId="qa" timelineId="root" playerRef={ref}
    selectedItem={null} reviewState={state} inspectorOpen={false} onToggleInspector={() => {}} onImport={async () => {}} />);
}
function decoded(color: 'red' | 'blue') {
  const sample = document.createElement('canvas').getContext('2d')!;
  for (const el of canvas().querySelectorAll('video,canvas')) {
    if (!(el instanceof HTMLCanvasElement || el instanceof HTMLVideoElement && el.readyState >= 2)) continue;
    if (!el.getBoundingClientRect().width) continue;
    sample.drawImage(el, 0, 0, 1, 1);
    const [r, , b] = sample.getImageData(0, 0, 1, 1).data;
    if (color === 'red' ? r > 200 && b < 30 : b > 200 && r < 30) return true;
  }
  return false;
}
async function run() {
  render('prores.mov');
  await until(loading, 'pending ProRes placeholder');
  // Wait until the derivative request is actually held, not just until the probe starts.
  await fetch('/qa/held?src=prores.mov');
  check(loading() && !canvas().querySelector('video'), 'pending mounted a video');
  check(!errors.length && !/No src passed/i.test(document.body.innerText), `pending error: ${errors}`);
  const transport = ref.current;
  await fetch('/qa/release?src=prores.mov');
  await until(() => !loading() && decoded('red'), 'red proxy frame');
  check(transport && ref.current === transport, 'Player transport was replaced');
  check(!errors.length, `ProRes mount error: ${errors}`);
  render('direct.mp4');
  await until(() => decoded('blue'), 'blue direct master');
  const video = Array.from(canvas().querySelectorAll('video')).find(el => el.currentSrc.includes('direct.mp4'));
  check(video, 'native decoder not mounted');
  await fetch('/qa/break-master');
  const failure = new Promise<string>(resolve => video!.addEventListener('error', () => resolve(video!.currentSrc || video!.src), { once: true }));
  video!.load(); // real media error on the bound master; not an invocation of the policy helper
  const failedSrc = await failure;
  await until(loading, `rejected master placeholder after ${failedSrc}`);
  await fetch('/qa/held?src=direct.mp4');
  const masterSelector = 'video[src*="/media/uploads/direct.mp4"]';
  check(!canvas().querySelector(masterSelector), 'master still bound while pending');
  let rebound = false;
  const observer = new MutationObserver(records => {
    rebound ||= !!canvas().querySelector(masterSelector) || records.some(record =>
      [...record.addedNodes].some(node => node instanceof Element && (node.matches(masterSelector) || node.querySelector(masterSelector))));
  });
  observer.observe(canvas(), { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  await fetch('/qa/release?src=direct.mp4');
  await until(() => !loading() && decoded('red'), 'red proxy after native error');
  ref.current!.seekTo(12);
  await until(() => ref.current?.getCurrentFrame() === 12 && decoded('red'), 'seek after recovery');
  observer.disconnect();
  check(ref.current === transport && !rebound && !canvas().querySelector(masterSelector), 'master rebound or transport reset');
  check(!/No src passed/i.test(errors.join(' ') + document.body.innerText), 'missing src reached decoder');
}
void run().then(() => 'PASS', error => String(error)).then(result => fetch('/qa/result', { method: 'POST', body: result }));
