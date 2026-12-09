import { commitPenGesture } from '../components/timeline/useTimelinePointer';
import { newManualCaptions } from '../captions/manualCaptions';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useClipPreview } from '../media/clipPreview';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateGenericAdd } from '../agent/tools/edit-item-generic';
import { execEditItemTool } from '../agent/tools/edit-item-tools';
import type { AgentContext } from '../agent/context';
import { mediaWindowCommand } from '../agent/tools/edit-item-commit';
import { createCommandBus, type CommandReceipt } from './commandBus';
import { CommandStepError, plan, type CommandInput } from './commandPlan';
import { createEditorStore, replayActions } from './store';
import { sampleBoundary } from './ticks';
import type { ProjectDoc } from './types';
import { activeEditorState } from './types';
import { subscribeEditorAutosave } from './useEditorProjectPersistence';
import { saveProject, loadProjectForEditing }  from '../persist/projectStore';
import { captureDragTarget, commitCaptionGesture, commitTimelineDragGesture } from '../components/timeline/timelineDragCommit';
import { spawnSync } from 'node:child_process';

const projectId = 'integration';
const doc: ProjectDoc = { version: 8, timebase: '254016000000', mediaFolders: [],
  assets: [{ id: 'music', kind: 'audio', name: 'music', src: '/music.wav', durationInFrames: 30 }],
  activeTimelineId: 'cut', timelines: [{ id: 'cut', order: 0, name: 'Cut', width: 1920, height: 1080, fps: 30,
    items: [], selectedId: null, trackOrder: ['A1'] }] };
const toolArgs = { adds: [{ type: 'audio', assetId: 'music', track: 'A1', sourceStartMs: 10 }], expectedRevision: 0 };
async function editorChecks() {
  const bus = createCommandBus({ projectId, revision: 0, doc });
  const live = createEditorStore(doc, projectId);
  const ctx: AgentContext = { getDoc: live.getSnapshot, getState: () => activeEditorState(live.getSnapshot()),
    commands: live.commands, templates: [], audio: [], getProjectId: () => projectId, getCreativeMode: () => null };
  const toolResult = await execEditItemTool('edit_item', toolArgs, ctx) as { ok: boolean; receipt: CommandReceipt };
  assert.equal(toolResult.ok, true, JSON.stringify(toolResult));
  assert.equal(toolResult.receipt.status, 'applied');
  assert.equal(sampleBoundary(BigInt(live.bus.getSnapshot().doc.timelines[0]!.items[0]!.srcInTick!), 48_000), 480n);
  const staleTool = await execEditItemTool('edit_item', toolArgs, ctx) as { ok: boolean; status: string };
  assert.equal(staleTool.status, 'stale');
  assert.equal(live.bus.checkpoint().receipts.length, 1);
  console.log('real edit_item to live UI owner: sample=480 receipt=', toolResult.receipt, 'stale retry=', staleTool);
  const dragState = activeEditorState(live.getSnapshot()), clip = dragState.items[0]!;
  const frozen = captureDragTarget(dragState, live.commands)!;
  const drag = { mode: 'move' as const, id: clip.id, baseStart: 0, baseDur: clip.durationInFrames, baseSrcIn: clip.srcInFrame!,
    baseTrack: clip.track, targetTrack: clip.track, deltaF: 3, startX: 0, snapAt: null };
  assert.equal((await commitTimelineDragGesture(dragState, live.commands, drag, 'selection', undefined, undefined, frozen))?.status, 'applied');
  assert.equal(live.bus.getSnapshot().doc.timelines[0]!.items[0]!.startFrame, 3);
  assert.equal((await commitTimelineDragGesture(dragState, live.commands, drag, 'selection', undefined, undefined, frozen))?.status, 'stale');
  assert.equal(live.bus.historyDepth().undo, 2);
  console.log('pointer release: targeted move applied; same pointer-down revision rejected after commit');
  // Exercise the same release planners used by the mounted timeline. Each must
  // produce precisely one receipt, one revision and one undo root.
  const gestureDoc = structuredClone(live.content.getSnapshot());
  const gt = gestureDoc.timelines[0]!;
  const first = gt.items[0]!;
  first.keyframes = { volume: [{ frame: 0, value: 1, easing: 'linear' }] };
  gt.trackOrder = ['A1', 'A2', 'C1'];
  gt.items.push({ ...first, id: 'second', track: 'A2' });
  gt.selectedIds = [first.id, 'second']; gt.selectedId = first.id;
  const gestures = createEditorStore(gestureDoc, 'gestures');
  const current = () => activeEditorState(gestures.getSnapshot());
  const target = () => captureDragTarget(current(), gestures.commands)!;
  await commitTimelineDragGesture(current(), gestures.commands, { ...drag, baseStart: first.startFrame, deltaF: 2 }, 'selection');
  assert.equal(current().items[0]!.startFrame, first.startFrame + 2);
  assert.equal(current().items[1]!.startFrame, first.startFrame + 2);
  await commitTimelineDragGesture(current(), gestures.commands, { ...drag, mode: 'trim-right', deltaF: 3 }, 'rate-stretch');
  assert.notEqual(current().items[0]!.durationTicks, first.durationTicks);
  commitPenGesture(current(), gestures.commands, { itemId: first.id, prop: 'volume', fromFrame: 0, frame: 1, value: 0.7, laneTop: 0, laneHeight: 1 }, target());
  assert.equal(current().items[0]!.keyframes?.volume?.[0]?.frame, 1);
  commitCaptionGesture(current(), gestures.commands, [{ type: 'setCaptions', track: 'C1', captions: newManualCaptions() },
    { type: 'updateCaptions', track: 'C1', patch: { enabled: false } }], target());
  assert.equal(current().tracks?.C1?.captions?.enabled, false);
  assert.equal(gestures.bus.getSnapshot().revision, 4);
  assert.equal(gestures.bus.checkpoint().receipts.length, 4);
  assert.equal(gestures.bus.historyDepth().undo, 4);
  console.log('compound move / rate-stretch / pen / caption: four releases, four receipts, four undo roots');
  const result = validateGenericAdd(doc.timelines[0]!, doc.assets, { type: 'audio', assetId: 'music', sourceStartMs: 10 });
  assert.equal(result.ok, true);
  const add = mediaWindowCommand(doc, 'cut', result, 'clip');
  const envelope = await plan(bus.getSnapshot(), add);
  const receipt = await bus.apply(envelope);
  assert.equal(receipt.status, 'applied');
  const after = bus.getSnapshot();
  const tick = after.doc.timelines[0]!.items[0]!.srcInTick!;
  assert.equal(sampleBoundary(BigInt(tick), 48_000), 480n);
  console.log('agent window -> bus', { receipt, srcInTick: tick, firstSample: 480 });

  const ledger = bus.checkpoint().receipts;
  const stale = await bus.apply(await plan(after, { type: 'tl.rename', timelineId: 'cut', name: 'stale' }, { expectedRevision: 0 }));
  assert.equal(stale.status, 'stale');
  assert.deepEqual(bus.checkpoint().receipts, ledger);
  assert.equal(bus.getSnapshot(), after);
  console.log('bus stale', stale);

  const edit = { type: 'setVolume', timelineId: 'cut', trackId: 'A1', itemId: 'clip', volume: 0.2 } as const;
  // A proposal can prepare this edit after the placement. Approving just the volume
  // operation against the original empty timeline must not succeed or mint a receipt.
  const empty = createCommandBus({ projectId, revision: 0, doc });
  const subset = await empty.apply(await plan(after, edit, { expectedRevision: 0 }));
  assert.equal(subset.status, 'invalid');
  assert.equal(subset.failedIndex, 0);
  assert.equal(empty.getSnapshot().doc, doc);
  assert.equal(empty.checkpoint().receipts.length, 0);
  assert.throws(() => replayActions(doc, [{ type: 'setVolume', id: 'clip', volume: 0.2 }]), CommandStepError);
  for (const malformed of [{ ...edit, timelineId: '' }, { ...edit, type: 'unknown' }]) {
    await assert.rejects(plan(after, malformed as CommandInput), CommandStepError);
  }
  console.log('deselected placement', subset);

  const folder = await mkdtemp(join(tmpdir(), 'command-history-'));
  try {
    const path = join(folder, 'checkpoint.json');
    await writeFile(path, JSON.stringify(bus.checkpoint()));
    const reopened = createCommandBus(JSON.parse(await readFile(path, 'utf8')));
    assert.deepEqual(reopened.historyDepth(), { undo: 1, redo: 0 });
    assert.deepEqual(await reopened.apply(envelope), receipt);
    assert.equal((await reopened.apply(await plan(reopened.getSnapshot(), { type: 'undo' }))).status, 'applied');
    assert.deepEqual(reopened.getSnapshot().doc, doc);
    assert.equal((await reopened.apply(await plan(reopened.getSnapshot(), { type: 'redo' }))).status, 'applied');
    assert.deepEqual(reopened.getSnapshot().doc, JSON.parse(JSON.stringify(after.doc)));
    console.log('checkpoint reopen: undo depth 1, cached receipt, preimage and redo verified');
  } finally { await rm(folder, { recursive: true, force: true }); }

  const store = createEditorStore(after.doc, projectId);
  let dirty = 0, viewChanges = 0;
  const stop = store.content.subscribe(() => dirty++), stopView = store.subscribe(() => viewChanges++);
  const fetchBefore = globalThis.fetch;
  const locationBefore = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:' } });
  let posts = 0;
  let storedValue: ProjectDoc | undefined;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/project-document/write')) {
      assert.equal(init?.method, 'POST');
      posts++;
      storedValue = JSON.parse(String(init?.body)).value;
      return Response.json({ accepted: true, found: true, value: JSON.parse(String(init?.body)).value, currentRevision: 'r1' });
    }
    if (String(url).includes('/entry?key=project%3A') && storedValue) return Response.json({ found: true, value: storedValue });
    if (String(url).endsWith('/merge')) return Response.json({ version: 1, entries: { projects: [] } });
    return Response.json({ found: false });
  };
  const pending: { current: { projectId: string; doc: ProjectDoc } | null } = { current: null };
  let saving: ReturnType<typeof saveProject> | undefined;
  const off = subscribeEditorAutosave(projectId, store.content, pending, () => {
    if (pending.current) saving = saveProject(projectId, pending.current.doc);
    pending.current = null;
  });
  try {
    for (let i = 0; i < 200; i++) store.commands.selectItem(i % 2 ? null : 'clip');
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal(viewChanges, 200);
    assert.equal(dirty, 0);
    assert.equal(posts, 0);
    assert.equal(store.bus.getSnapshot().revision, 0);
    assert.equal(store.content.getSnapshot(), after.doc);
    const changed = structuredClone(store.getSnapshot());
    changed.timelines[0]!.items[0]!.volume = 0.3;
    const editReceipt = store.commands.replaceDocument(changed, 0);
    await new Promise(resolve => setTimeout(resolve, 550));
    await saving;
    assert.equal(dirty, 1, 'positive control: an actual edit must notify the content subscriber');
    assert.equal(posts, 1, 'positive control: a real edit must reach the HTTP transport after debounce');
    const loaded = await loadProjectForEditing(projectId);
    assert.equal(loaded.status, 'ok');
    const reopened = createEditorStore(loaded.doc, projectId);
    assert.equal(reopened.bus.historyDepth().undo, 1);
    assert.deepEqual(reopened.bus.checkpoint().receipts, store.bus.checkpoint().receipts);
    assert.equal(reopened.bus.checkpoint().receipts.at(-1)?.commandId, editReceipt.commandId);
    reopened.commands.undo();
    assert.deepEqual(JSON.parse(JSON.stringify(reopened.content.getSnapshot())), JSON.parse(JSON.stringify(after.doc)));
    console.log('normal autosave -> loadProjectForEditing -> createEditorStore: undo depth 1, preimage restored');
    console.log('production store + autosave: 200 clicks, 200 view changes, 0 dirty docs, 0 HTTP writes; content edit: 1 HTTP POST');
  } finally {
    off(); stop(); stopView();
    globalThis.fetch = fetchBefore;
    if (locationBefore) Object.defineProperty(globalThis, 'location', locationBefore);
    else Reflect.deleteProperty(globalThis, 'location');
  }

}

async function offlineChecks() {
  const { OfflineExternalEditRuntime } = await import('../../server/external-agent/offline-runtime');
  const { withSerializedProjectStore, getStoredEntry } = await import('../../server/plugins/project-store');
  const key = `project:${projectId}`;
  await withSerializedProjectStore(s => s.writeEntryExact(key, doc));
  const runtime = await OfflineExternalEditRuntime.create(projectId, `http://localhost/#/editor/${projectId}`, {
    isBrowserConnected: () => false,
  });
  try {
    const started = await runtime.execute('begin_edit_session', { approvalMode: 'auto' });
    assert(started && typeof started === 'object' && 'editSessionId' in started && typeof started.editSessionId === 'string');
    const { editSessionId } = started;
    await runtime.execute('edit_item', { adds: toolArgs.adds, editSessionId });
    assert.deepEqual((await getStoredEntry(key)).value, doc);
    const staged = await runtime.execute('get_edit_session', { editSessionId });
    assert(staged && typeof staged === 'object' && 'operationCount' in staged && staged.operationCount === 1);
    const newer = { ...doc, timelines: [{ ...doc.timelines[0]!, name: 'concurrent edit' }] };
    await withSerializedProjectStore(s => s.writeEntryExact(key, newer));
    await assert.rejects(runtime.execute('review_edit_session', { editSessionId, summary: 'place audio' }), /changed ownership or revision/);
    assert.deepEqual((await getStoredEntry(key)).value, newer);
    console.log('offline review: stale durable ownership revision rejected; newer SQLite document unchanged');
  } finally { await runtime.dispose(); }
}

async function checkDerivativeQueue() {
  // Called in the isolated-profile subprocess. Two cold, valid WAVs: warming one
  // before the clicks makes the second source the positive control, not a cache hit.
  const { uploadDir } = await import('../../server/media-dir');
  const { mediaPreviewPlugin } = await import('../../server/plugins/media-preview');
  const { DerivativeQueue } = await import('../../server/derivative-queue');
  const uploads = uploadDir();
  const names = ['first.wav', 'replacement.wav'];
  const wav = Buffer.alloc(44 + 1600);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  await mkdir(uploads, { recursive: true });
  await Promise.all(names.map(name => writeFile(join(uploads, name), wav)));

  const { createServer } = await import('vite');
  const server = await createServer({ configFile: false, root: uploads,
    cacheDir: join(uploads, '.vite-test'), plugins: [mediaPreviewPlugin()],
    optimizeDeps: { noDiscovery: true }, server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
  await server.listen();
  const addr = server.httpServer?.address();
  assert(addr && typeof addr === 'object');
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (input, init) => fetchBefore(new URL(String(input), `http://127.0.0.1:${addr.port}`), init);
  const spy = mock.method(DerivativeQueue.prototype, 'acquire'); // call through, including real cache lookup/build
  const before = structuredClone(doc);
  const src = (name: string) => `/media/uploads/${name}`;
  before.timelines[0]!.items.push({ id: 'music', name: 'Music', kind: 'audio', track: 'A1',
    src: src(names[0]!), startFrame: 0, durationInFrames: 3 });
  const store = createEditorStore(before, projectId);
  const status = new Map<string, string>();
  let renders = 0;
  function Preview() {
    const view = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const clip = view.timelines[0]!.items[0]!;
    const preview = useClipPreview(clip.src, clip.kind, clip.sourceRevision);
    useEffect(() => { renders++; if (preview) status.set(clip.src!, preview.waveformStatus); }, [view, clip, preview]);
    return null;
  }
  // The probe renders no DOM nodes; React still owns effect dependencies,
  // mount/unmount and all 200 individual external-store updates.
  const ownerDocument = Object.assign(new EventTarget(), { defaultView: { HTMLIFrameElement: class {} } });
  const windowBefore = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: ownerDocument.defaultView });
  const host = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument });
  const root = createRoot(host as unknown as Element);
  const ready = async (name: string) => {
    const limit = Date.now() + 15000;
    while (!status.has(src(name)) && Date.now() < limit) await new Promise(r => setTimeout(r, 10));
    assert.equal(status.get(src(name)), 'ready', `waveform for ${name}`);
  };
  try {
    flushSync(() => root.render(createElement(Preview)));
    await ready(names[0]!);
    assert.equal(spy.mock.callCount(), 1, 'initial waveform reached the real queue');
    const warmRenders = renders;
    spy.mock.resetCalls();
    for (let i = 0; i < 200; i++) flushSync(() => store.commands.selectItem(i % 2 ? null : 'music'));
    await new Promise(r => setTimeout(r, 550));
    assert.equal(renders - warmRenders, 200);
    assert.equal(spy.mock.callCount(), 0, 'selection must not enqueue a derivative');
    const edit = structuredClone(store.getSnapshot());
    edit.timelines[0]!.items[0]!.src = src(names[1]!);
    flushSync(() => { store.commands.replaceDocument(edit, 0); });
    await ready(names[1]!);
    assert.equal(spy.mock.callCount(), 1, 'cold audio source replacement must enqueue exactly one waveform');
    assert.match(String(spy.mock.calls[0]!.arguments[0]), /replacement\.wav.*waveform/);
    console.log('DerivativeQueue.acquire: warmup=1; 200 selection renders=0 jobs; one audio-source edit=1 waveform job');
  } finally {
    root.unmount();
    spy.mock.restore();
    globalThis.fetch = fetchBefore;
    await server.close();
    // React schedules passive unmount work on its next host callback.
    await new Promise<void>(resolve => setImmediate(resolve));
    if (windowBefore) Object.defineProperty(globalThis, 'window', windowBefore);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

async function checkAgentWriters() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  // Construct the literal search terms without making this assertion itself a match.
  const words = ['apply' + 'Doc', 'apply' + 'State', 'setFull' + 'State', 'tl.' + 'setDoc'];
  const hits: string[] = [];
  async function walk(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), relative = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(path, relative);
      else if (entry.isFile()) {
        const content = await readFile(path, 'utf8');
        for (const [index, line] of content.split('\n').entries()) {
          if (words.some(word => line.includes(word))) hits.push(`${relative}:${index + 1}`);
        }
      }
    }
  }
  for (const tree of ['src', 'server']) await walk(join(root, tree), tree);
  const agentRoots = ['src/agent/', 'server/external-agent/'];
  const agent = hits.filter(hit => agentRoots.some(prefix => hit.startsWith(prefix))).sort();
  const nonAgent = hits.filter(hit => !agentRoots.some(prefix => hit.startsWith(prefix))).sort();
  console.log('writer sweep:', JSON.stringify({ agentRoots, agent, nonAgent }));
  assert.deepEqual(agent, [], 'AI-originated paths must contain zero legacy writer hits');
}
if (process.argv[2] === '--offline') {
  await checkDerivativeQueue();
  await offlineChecks();
} else {
  await editorChecks();
  const home = await mkdtemp(join(tmpdir(), 'command-offline-'));
  // The ledger and the project database have process-lifetime handles. Start its
  // runtime after home isolation; wait for OS handle release before cleanup.
  try {
    const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1]!, '--offline'], {
      stdio: 'inherit', env: { ...process.env, HOME: home, USERPROFILE: home, OPENCHATCUT_DATA_DIR: home },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.signal ?? 'offline integration');
  } finally { await rm(home, { recursive: true, force: true }); }
  await checkAgentWriters();
}
