import { reduce } from './reducerTimeline.js';
import { hydrateCommandDocument } from './commandPersistence.js';
import type { CommandReceipt, createCommandBus } from './commandBus.js';
import { documentDigest, planLocal, type CommandV1 } from './commandPlan.js';
import type { ProjectDoc, TimelineState } from './types.js';

export type DocumentWriter = ReturnType<typeof documentWriter>;
export function documentWriter(bus: ReturnType<typeof createCommandBus>, record?: (command: CommandV1, receipt: CommandReceipt) => void) {
  const revision = () => bus.getSnapshot().revision;
  const replaceDocument = (doc: ProjectDoc, expectedRevision = revision()): CommandReceipt => {
    const snapshot = bus.getSnapshot();
    const cmd = planLocal(snapshot, { type: 'replaceDocument', beforeDigest: documentDigest(snapshot.doc),
      doc: JSON.parse(JSON.stringify(hydrateCommandDocument(doc))) }, { expectedRevision });
    const receipt = bus.applyLocal(cmd);
    if (receipt.status !== 'applied') throw Object.assign(new Error(receipt.reason), { outcome: receipt.status });
    record?.(cmd, receipt);
    return receipt;
  };
  const replaceTimeline = (state: TimelineState, expectedRevision = revision(), target?: string) => {
    const before = bus.projectedDoc();
    const id = target ?? ('id' in state && typeof state.id === 'string' ? state.id : undefined);
    const timeline = before.timelines.find(t => t.id === id);
    if (!timeline || ('id' in state && state.id !== id)) throw new Error('Missing or mismatched timeline target');
    const baseline = { ...timeline, assets: before.assets };
    const normalized = reduce(baseline, { type: 'setFullState', state });
    if (normalized === baseline && state !== baseline) throw new Error('Rejected timeline edit');
    const { assets: _assets, ...fields } = normalized;
    return replaceDocument({ ...before, timelines: before.timelines.map(t => t !== timeline ? t : {
      ...t, ...fields, id: t.id, name: t.name, order: t.order,
    }) }, expectedRevision);
  };
  return { replaceDocument, replaceTimeline, commandRevision: revision };
}
