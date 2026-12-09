// npx tsx src/editor/commandBus.verify.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { createCommandBus, type CommandReceipt, type CommandResult } from './commandBus.js';
import { payloadDigest, plan, type CommandInput, type CommandV1, type PlanOptions } from './commandPlan.js';
import type { ProjectDoc } from './projectTypes.js';
import { viewOf } from './sessionStore.js';
import type { Timeline } from './timelineTypes.js';

const item = { timelineId: 'B', trackId: 'V1', itemId: 'clip' };
const SAMPLE = 5_292_000n;
const tab = (id: string, order: number): Timeline => ({
  id, order, name: `Tab ${id}`, fps: 30, width: 1920, height: 1080, trackOrder: ['V1', 'A1'],
  selectedId: `only-${id}`, items: [
    { id: 'clip', kind: 'video', name: id, track: 'V1', startFrame: 0, durationInFrames: 30,
      startTick: '0', durationTicks: '254016000000', srcInTick: '0' },
    { id: `only-${id}`, kind: 'audio', name: id, track: 'A1', startFrame: 0, durationInFrames: 30,
      startTick: '0', durationTicks: '254016000000', srcInTick: '0' },
  ],
});
const fixture = (): ProjectDoc => ({
  version: 8, timebase: '254016000000', assets: [], mediaFolders: [],
  activeTimelineId: 'A', timelines: [tab('A', 0), tab('B', 1)],
});
function freezeDeep<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freezeDeep);
  }
  return value;
}
const open = (doc = fixture(), revision = 0, projectId = 'project') =>
  createCommandBus({ projectId, doc: freezeDeep(doc), revision });
type Bus = ReturnType<typeof open>;
const rename = (name: string): CommandInput => ({ type: 'tl.rename', timelineId: 'B', name });
const volume = (value: number): CommandInput => ({ type: 'setVolume', ...item, volume: value });
const required = (result: CommandResult): CommandReceipt => {
  assert.equal(result.status, 'applied', JSON.stringify(result));
  return result;
};
const send = async (bus: Bus, input: CommandInput | CommandInput[], opts: PlanOptions = {}) =>
  required(await bus.apply(await plan(bus.getSnapshot(), input, opts)));
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function allocatorModes() {
  const snapshot = open().getSnapshot();
  const draft: CommandInput = { type: 'setItemTranscript', ...item,
    words: [{ text: 'first', start: 0, end: 10 }, { text: 'next', start: 10, end: 20 }] };
  const ids = (cmd: CommandV1) => {
    const transcript = cmd.commands[0]!;
    assert.equal(transcript.type, 'setItemTranscript');
    return [cmd.commandId, transcript.generationId, ...transcript.words.map(word => word.id)];
  };
  const seededPlan = () => {
    let next = 0;
    return plan(snapshot, draft, { allocateId: kind => `seed:${kind}:${next++}` });
  };
  const seeded = ids(await seededPlan());
  assert.deepEqual(ids(await seededPlan()), seeded);
  assert.equal(new Set(seeded).size, 4);
  assert.ok(seeded.every(id => id.startsWith('seed:')));
  const defaults = [...ids(await plan(snapshot, draft)), ...ids(await plan(snapshot, draft))];
  assert.equal(new Set(defaults).size, 8); // distinct command, generation and word IDs in both plans
  console.log(`allocators: ${seeded.length} identical seeded IDs, ${new Set(defaults).size} distinct default IDs across two plans`);
}

async function replay() {
  const bus = open(), replica = open();
  const originalA = bus.getSnapshot().doc.timelines[0], replicaA = replica.getSnapshot().doc.timelines[0];
  const journal: string[] = [], receipts: CommandReceipt[] = [];
  let seq = 0, copyId = '', trackId = '';
  for (let i = 0; i < 1000; i++) {
    const group = Math.floor(i / 10), tick = (BigInt(group + 1) * SAMPLE).toString();
    const operations: (CommandInput | CommandInput[])[] = [
      rename(`cut ${i}`), volume(group % 2 ? 0.5 : 1.5),
      { type: 'move', ...item, startTick: tick }, { type: 'retime', ...item, srcInTick: tick },
      { type: 'setItemTranscript', ...item, words: [{ text: 'a', start: 0, end: 10 }, { text: 'b', start: 10, end: 25 }] },
      { type: 'duplicate', ...item, startTick: '508032000000' }, { type: 'remove', ...item, itemId: copyId },
      { type: 'track.create', timelineId: 'B', kind: 'audio' },
      [{ type: 'track.rename', timelineId: 'B', trackId, name: `audio ${group}` },
        { type: 'select', timelineId: 'B', itemId: 'clip' }],
      { type: 'retime', ...item, durationTicks: (254_016_000_000n - BigInt(group + 1)).toString() },
    ];
    const cmd = await plan(bus.getSnapshot(), operations[i % 10]!, { allocateId: kind => `${kind}-${seq++}` });
    const first = cmd.commands[0]!;
    if (first.type === 'duplicate') copyId = first.newItemId;
    if (first.type === 'track.create') trackId = first.trackId;
    if (first.type === 'setItemTranscript') assert.equal(new Set([first.generationId, ...first.words.map(w => w.id)]).size, 3);
    assert.equal(cmd.expectedRevision, i);
    journal.push(JSON.stringify(cmd));
    const receipt = required(await bus.apply(cmd));
    assert.equal(receipt.revision, i + 1);
    assert.strictEqual(bus.getSnapshot().doc.timelines[0], originalA);
    receipts.push(receipt);
  }
  const forbidden = () => { throw new Error('Replay attempted to allocate an ID or read time/random'); };
  const guards = [mock.method(crypto, 'randomUUID', forbidden), mock.method(Date, 'now', forbidden),
    mock.method(Math, 'random', forbidden)];
  try {
    for (const [i, wire] of journal.entries()) {
      const receipt = required(await replica.apply(JSON.parse(wire)));
      assert.deepEqual(receipt, receipts[i]);
      assert.strictEqual(replica.getSnapshot().doc.timelines[0], replicaA);
    }
  } finally { guards.forEach(g => g.mock.restore()); }
  assert.equal(JSON.stringify(replica.getSnapshot()), JSON.stringify(bus.getSnapshot()));
  assert.deepEqual(replica.sessionStore.getSnapshot(), bus.sessionStore.getSnapshot());
  console.log(`replay: ${journal.length} identical receipts, revision=${replica.getSnapshot().revision}, receiptSHA256=${hash(JSON.stringify(receipts))}`);
  console.log(`targets: active=${replica.getSnapshot().doc.activeTimelineId}, edited=B, tab A reference unchanged on every apply`);
}

async function sessionIsolation() {
  const bus = open(), snapshot = bus.getSnapshot(), before = JSON.stringify(snapshot.doc);
  let writes = 0, views = 0;
  const stop = bus.subscribe(() => writes++), stopViews = bus.sessionStore.subscribe(() => views++);
  const cmds: CommandInput[] = [
    { type: 'select', timelineId: 'B', itemId: 'clip' },
    { type: 'select', timelineId: 'B', itemId: 'only-B', mode: 'add' },
    { type: 'select', timelineId: 'B', itemId: 'clip', mode: 'toggle' },
    { type: 'select', timelineId: 'B', itemId: null },
    { type: 'selectMany', timelineId: 'B', itemIds: ['clip'] }, { type: 'selectAll', timelineId: 'B' },
    { type: 'setPlayhead', timelineId: 'B', tick: SAMPLE.toString() },
    { type: 'setHover', timelineId: 'B', itemId: 'clip' }, { type: 'switchTimeline', timelineId: 'B' },
  ];
  for (const c of cmds) {
    const receipt = await send(bus, c);
    assert.equal(receipt.revision, 0);
    assert.equal(receipt.contentChanged, false);
    assert.strictEqual(bus.getSnapshot(), snapshot);
  }
  const current = bus.sessionStore.getSnapshot();
  assert.equal(current.activeTimelineId, 'B');
  assert.deepEqual(viewOf(current, 'B'), { selectedIds: ['clip', 'only-B'], playheadTick: '5292000', hoveredItemId: 'clip' });
  assert.deepEqual(viewOf(current, 'A').selectedIds, ['only-A']);
  assert.equal(bus.getSnapshot().doc.activeTimelineId, 'A');
  assert.equal(JSON.stringify(snapshot.doc), before);
  assert.equal(views, cmds.length);
  assert.equal(writes, 0);
  assert.deepEqual(bus.historyDepth(), { undo: 0, redo: 0 });
  stop(); stopViews();
  console.log(`session: ${views} view publications, content publications=${writes}, revision=${snapshot.revision}, ProjectDoc identity unchanged`);
}

async function rollback() {
  const doc = fixture();
  doc.timelines[1]!.tracks = { V1: { locked: true } };
  const bus = open(doc);
  await send(bus, rename('pre-batch'));
  await send(bus, rename('earlier edit'));
  const redoTarget = structuredClone(bus.getSnapshot().doc), redoBytes = JSON.stringify(redoTarget);
  await send(bus, { type: 'undo' }); // leave distinct targets in both undo and redo
  const before = bus.getSnapshot(), bytes = JSON.stringify(before.doc);
  const preimage = structuredClone(before.doc);
  const beforeView = bus.sessionStore.getSnapshot(), depth = bus.historyDepth();
  let notifications = 0;
  bus.subscribe(() => notifications++);
  bus.sessionStore.subscribe(() => notifications++);
  // This remote plan was valid on its author's copy. Same revision does NOT
  // exempt the receiver from checking each member against actual local state.
  const scratch = open(fixture(), before.revision);
  const remote = await plan(scratch.getSnapshot(), [
    rename('never visible'), { type: 'select', timelineId: 'B', itemId: 'clip' }, volume(0.25),
  ], { commandId: 'transaction' });
  const result = await bus.apply(remote);
  assert.equal(result.status, 'invalid');
  assert.equal(result.failedIndex, 2);
  assert.match(result.reason, /Locked track/);
  assert.strictEqual(bus.getSnapshot(), before);
  assert.equal(result.revision, before.revision);
  assert.equal(bus.getSnapshot().revision, before.revision);
  assert.equal(JSON.stringify(bus.getSnapshot().doc), bytes);
  assert.strictEqual(bus.sessionStore.getSnapshot(), beforeView);
  assert.deepEqual(bus.historyDepth(), depth);
  assert.equal(notifications, 0);
  console.log(`rollback: failed step ${result.failedIndex + 1}/3 (${result.reason}), revision=${result.revision}, unchanged bytes=${Buffer.byteLength(bytes)}, publications=${notifications}, redo=${depth.redo}`);

  await send(bus, { type: 'undo' });
  assert.strictEqual(bus.getSnapshot().doc, doc);
  const cycled = await send(bus, { type: 'redo' });
  assert.deepEqual(bus.getSnapshot().doc, preimage);
  assert.equal(JSON.stringify(bus.getSnapshot().doc), bytes);
  assert.equal(cycled.revision, before.revision + 2); // only successful history operations advance the revision
  assert.deepEqual(bus.historyDepth(), depth);
  const redone = await send(bus, { type: 'redo' }); // exercise the actual redo entry that preceded the failed batch
  assert.deepEqual(bus.getSnapshot().doc, redoTarget);
  assert.equal(JSON.stringify(bus.getSnapshot().doc), redoBytes);
  assert.equal(redone.revision, cycled.revision + 1);
  console.log(`rollback history: rejected revision=${result.revision}, undo/redo restored preimage at ${cycled.revision}, retained redo restored original bytes at ${redone.revision}`);

  await send(bus, { type: 'undo' });
  assert.strictEqual(bus.getSnapshot().doc, before.doc);
  const retryBase = bus.getSnapshot(), retryPublications = notifications;
  const fixed = await plan(retryBase, remote.commands.slice(0, 2), { commandId: remote.commandId });
  const receipt = required(await bus.apply(fixed));
  assert.equal(receipt.revision, retryBase.revision + 1);
  assert.deepEqual(bus.historyDepth(), { undo: depth.undo + 1, redo: 0 });
  assert.equal(notifications - retryPublications, 2); // one publication per root for the whole batch
}

async function receiptsAndWire() {
  const bus = open();
  const before = bus.getSnapshot();
  const original = await plan(before, volume(0.75), { commandId: 'first' });
  const independent = hash('{"commands":[{"itemId":"clip","timelineId":"B","trackId":"V1","type":"setVolume","volume":0.75}]}');
  assert.equal(original.payloadDigest, independent);
  const wire = structuredClone(original);
  const bad = await bus.apply({ ...wire, payloadDigest: '0'.repeat(64) }); // deliberately corrupt; retry pristine wire below
  assert.equal(bad.status, 'conflict');
  assert.strictEqual(bus.getSnapshot(), before);
  const inFlight = bus.apply(wire);
  if (wire.commands[0]?.type === 'setVolume') wire.commands[0].volume = 0.5; // cannot change captured payload
  const first = required(await inFlight);
  assert.equal(bus.getSnapshot().doc.timelines[1]!.items[0]!.volume, 0.75);
  const stalePlan = await plan(before, rename('outdated'), { commandId: 'late' });
  await send(bus, { type: 'remove', ...item });
  const latest = bus.getSnapshot();
  assert.strictEqual(await bus.apply(original), first); // target is now absent AND expectedRevision is obsolete
  const mismatch = await plan(before, volume(0.25), { commandId: 'first' });
  assert.equal((await bus.apply(mismatch)).status, 'conflict');
  assert.equal((await bus.apply(wire)).status, 'conflict'); // changed payload with ORIGINAL cached digest
  const late = await bus.apply(stalePlan);
  assert.equal(late.status, 'stale');
  assert.strictEqual(bus.getSnapshot(), latest);
  assert.equal((await open(fixture(), 0, 'other').apply(original)).status, 'conflict');
  const other = open(fixture(), 0, 'other');
  const independentReceipt = required(await other.apply({ ...original, projectId: 'other' }));
  assert.equal(independentReceipt.projectId, 'other');
  console.log(`receipts: duplicate returned original revision=${first.revision} at current=${latest.revision}; wrong digest=${bad.status}; changed payload=conflict; stale expectedRevision=${late.status}`);
  const pending = open();
  const requests = await Promise.all([plan(pending.getSnapshot(), rename('one')), plan(pending.getSnapshot(), rename('two'))]);
  const concurrent = await Promise.all([pending.apply(requests[0]), pending.apply(requests[1]), pending.apply(requests[0])]);
  assert.deepEqual(concurrent.map(r => r.status), ['applied', 'stale', 'applied']);
  assert.strictEqual(concurrent[2], concurrent[0]);
}

async function malformed() {
  const bus = open(), before = bus.getSnapshot();
  const first = await plan(before, volume(0.75));
  const probes = [
    { type: 'not-a-command', ...item }, { type: 'toString', ...item },
    { type: 'select', itemId: 'clip' }, { type: 'setVolume', timelineId: 'B', volume: 0.5 },
    { type: 'setVolume', timelineId: 'B', itemId: 'clip', volume: 0.5 },
    { type: 'move', ...item, itemId: 'only-A', startTick: '0' }, { type: 'remove', ...item, trackId: 'A1' },
    { type: 'select', timelineId: 'B', itemId: 'only-A' }, { type: 'setPlayhead', timelineId: 'B', tick: '01' },
  ];
  for (const probe of probes) {
    const commands = [probe] as CommandV1['commands'];
    await assert.rejects(plan(before, commands));
    assert.equal((await bus.apply({ ...first, commands, payloadDigest: await payloadDigest({ commands }) })).status, 'invalid');
  }
  for (const rev of [1.5, -1, 2 ** 53, NaN]) {
    await assert.rejects(plan(before, volume(0.5), { expectedRevision: rev }));
    assert.equal((await bus.apply({ ...first, expectedRevision: rev })).status, 'invalid');
  }
  await assert.rejects(plan(before, []));
  await assert.rejects(plan(before, [rename('mixed history'), { type: 'undo' }]));
  assert.strictEqual(bus.getSnapshot(), before);
  const max = open(fixture(), Number.MAX_SAFE_INTEGER);
  assert.equal((await max.apply(await plan(max.getSnapshot(), rename('overflow')))).status, 'invalid');
  assert.deepEqual(max.historyDepth(), { undo: 0, redo: 0 });
  console.log(`malformed: ${probes.length} unknown/missing/wrong-target or tick probes and four invalid revisions rejected; current revision=${before.revision}`);
}

async function history() {
  const bus = open(), preimage = bus.getSnapshot().doc, bytes = JSON.stringify(preimage);
  for (let i = 0; i < 10_000; i++) {
    const changed = await send(bus, volume(0.5), { commandId: `edit-${i}` });
    assert.equal(changed.revision, i * 2 + 1);
    const undone = await send(bus, { type: 'undo' }, { commandId: `undo-${i}` });
    assert.equal(undone.revision, i * 2 + 2);
    assert.strictEqual(bus.getSnapshot().doc, preimage);
    assert.equal(JSON.stringify(preimage), bytes);
  }
  console.log(`history: 10000 edit/undo cycles, exact preimage by bytes and reference; revision=${bus.getSnapshot().revision}`);
  const gesture = open(), start = gesture.getSnapshot().doc;
  for (const value of [0.25, 0.5, 0.75]) {
    await send(gesture, volume(value), { gestureId: 'drag-1' });
    await send(gesture, { type: 'select', timelineId: 'B', itemId: 'clip' });
  }
  const end = gesture.getSnapshot().doc;
  assert.deepEqual(gesture.historyDepth(), { undo: 1, redo: 0 });
  await send(gesture, { type: 'undo' });
  assert.strictEqual(gesture.getSnapshot().doc, start);
  assert.deepEqual(viewOf(gesture.sessionStore.getSnapshot(), 'B').selectedIds, ['clip']);
  await send(gesture, { type: 'redo' });
  assert.strictEqual(gesture.getSnapshot().doc, end);
  await send(gesture, { type: 'undo' });
  await send(gesture, rename('branch'));
  assert.deepEqual(gesture.historyDepth(), { undo: 1, redo: 0 });
  const bound = open(), roots = [bound.getSnapshot().doc];
  for (let i = 1; i <= 107; i++) {
    await send(bound, rename(`edit ${i}`));
    roots.push(bound.getSnapshot().doc);
    assert.deepEqual(bound.historyDepth(), { undo: Math.min(i, 100), redo: 0 });
  }
  for (let i = 1; i <= 100; i++) {
    await send(bound, { type: 'undo' });
    assert.strictEqual(bound.getSnapshot().doc, roots[107 - i]);
    assert.deepEqual(bound.historyDepth(), { undo: 100 - i, redo: i });
  }
  assert.equal((await bound.apply(await plan(bound.getSnapshot(), { type: 'undo' }))).status, 'invalid');
  for (let i = 1; i <= 100; i++) {
    await send(bound, { type: 'redo' });
    assert.strictEqual(bound.getSnapshot().doc, roots[7 + i]);
    assert.deepEqual(bound.historyDepth(), { undo: i, redo: 100 - i });
  }
  console.log(`snapshots: ${roots.length - 1} edits, retained=${bound.historyDepth().undo}; 100 undo + 100 redo; drag grouped; redo branch invalidated`);
}

await allocatorModes();
await replay();
await sessionIsolation();
await rollback();
await receiptsAndWire();
await malformed();
await history();
console.log('commandBus.verify: PASS');
