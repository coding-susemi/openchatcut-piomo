// Run: npx tsx server/plugins/project-store-project-document.verify.ts
import assert from 'node:assert/strict';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';
import { revisionOf } from '../../src/agent/external-edit-session.ts';
import { INITIAL } from '../../src/editor/initial.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { createProject, docFromTimeline, loadProject } from '../../src/persist/projectStore.ts';
import { clipPreviewSrc, setClipPreviewAttached } from '../../src/media/previewMedia.ts';
import {
  projectEditOwnershipKey,
  renewedProjectEditOwnership,
  type ProjectEditOwnershipClaim,
} from '../external-agent/project-edit-ownership-codec.ts';
import { createProjectDocumentStoreOperation } from './project-store-project-document.ts';
import type { LockedProjectStore } from './project-store.ts';

function projectDoc(width: number): ProjectDoc {
  return docFromTimeline({ ...INITIAL, width, height: 1080, items: [] });
}

const projectId = 'project-doc-cas';
const projectKey = `project:${projectId}`;
const original = projectDoc(1920);
const originalRevision = revisionOf(original);
const claim: ProjectEditOwnershipClaim = {
  projectId,
  ownerKind: 'browser',
  ownerId: 'browser-owner',
  epoch: 4,
  baseRevision: originalRevision,
};
const entries = new Map<string, unknown>([
  [projectKey, original],
  [projectEditOwnershipKey(projectId), renewedProjectEditOwnership(claim, originalRevision)],
]);
const store: LockedProjectStore = {
  readEntry: async (key) => entries.has(key)
    ? { found: true, value: entries.get(key) }
    : { found: false },
  writeEntry: async (key, value) => { entries.set(key, value); },
  writeEntryExact: async (key, value) => { entries.set(key, value); },
  removeEntry: async (key) => { entries.delete(key); },
};
const compareAndSwap = createProjectDocumentStoreOperation(async (work) => work(store));
const updated = projectDoc(1280);
const applied = await compareAndSwap({
  operation: 'project-document-cas',
  key: projectKey,
  expectedRevision: originalRevision,
  ownerId: claim.ownerId,
  ownershipEpoch: claim.epoch,
  value: updated,
});
assert.equal(applied.accepted, true);
assert.equal(applied.currentRevision, revisionOf(updated));
assert.equal(applied.ownershipEpoch, claim.epoch);

const stale = await compareAndSwap({
  operation: 'project-document-cas',
  key: projectKey,
  expectedRevision: originalRevision,
  ownerId: claim.ownerId,
  ownershipEpoch: claim.epoch,
  value: projectDoc(720),
});
assert.equal(stale.accepted, true, 'CAS removed: a save with a stale revision still lands');
const landed = entries.get(projectKey) as { timelines?: readonly { width: number }[] };
assert.equal(landed.timelines?.[0]?.width, 720, 'the latest write wins');

// Even an explicitly supplied playback projection must not reach either backing store.
const master = '/media/uploads/camera.mov';
const uri = '/api/preview-proxy-file?' + new URLSearchParams({src:master,epoch:'1',playlist:'1'});
setClipPreviewAttached('cut',true);
const attached = clipPreviewSrc('cut',master,{status:'ready',reason:'vod-viewport',previewSrc:uri})!;
assert.equal(attached,uri);
const projected = docFromTimeline({...INITIAL,items:[{id:'cut',kind:'video',track:'V1',name:'cut',src:master,startFrame:0,durationInFrames:30}]});
projected.timelines[0]!.items[0]!.src = attached;
projected.assets = [{id:'asset',kind:'video',name:'camera',src:attached,durationInFrames:30}];
const saveProjection = (value:ProjectDoc) => compareAndSwap({operation:'project-document-write',key:projectKey,
  expectedRevision:originalRevision,ownerId:claim.ownerId,ownershipEpoch:claim.epoch,value});
assert.equal((await saveProjection(projected)).accepted,true);
function assertMasterOnly(doc:ProjectDoc) {
  assert.equal(doc.timelines[0]!.items[0]!.src,master);
  assert.equal(doc.assets[0]!.src,master);
  assert.ok(!JSON.stringify(doc).includes('/api/preview-proxy'));
}
assertMasterOnly(entries.get(projectKey) as ProjectDoc);
const created = await createProject('attached',projected);
assertMasterOnly((await loadProject(created.id))!);
assert.equal(projected.timelines[0]!.items[0]!.src,attached,'saving does not mutate the player');
projected.timelines[0]!.items[0]!.src='/api/preview-proxy-file?playlist=1';
await assert.rejects(saveProjection(projected),/relink/);
assertMasterOnly(entries.get(projectKey) as ProjectDoc);
setClipPreviewAttached('cut',undefined);

const future = { version: CURRENT_PROJECT_VERSION + 100, sentinel: 'preserve-raw' };
entries.set(projectKey, future);
await assert.rejects(
  compareAndSwap({
    operation: 'project-document-cas',
    key: projectKey,
    expectedRevision: revisionOf(updated),
    ownerId: claim.ownerId,
    ownershipEpoch: claim.epoch,
    value: projectDoc(640),
  }),
  /corrupt or unsupported/,
);
assert.equal(entries.get(projectKey), future, 'unsupported future ProjectDoc bytes remain unchanged');

console.log('project-store-project-document.verify.ts: ok');
