import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MediaAsset } from '../editor/types';
import { t } from '../i18n/locale';
import { GenerationPanelView } from './GenerationPanel';
import { jobFromProgress, jobFromResponse, type PanelJob } from './generationPanelJob';
import {
  allowedMode, durationChoices, editDraft, initialDraft, modelChoices, modes, panelCapabilities, panelRequest,
  poolImages, type GenerationDraft,
} from './generationPanelModel';
import type { GenerationPanelController } from './useGenerationPanel';

// This verifier never contacts the application or a provider, even on a configured machine.
const originalFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = (..._args) => { fetches++; throw new Error('Network access forbidden in panel verifier'); };
try {
  const omni = 'omni-1.2-flash';
  const all = Array.from({ length: 13 }, (_, i) => i + 3);
  const model = (name: string) => ({ name, aliases: [name], alias: name, isDefault: false });
  const video = (name: string, durations: number[], retiresOn: string | null = null) => ({
    ...model(name), durations, retiresOn, maxDuration: Math.max(...durations), refCap: 3,
  });
  const raw = { installed: true, supported: true, configured: true, ready: true, path: 'fixture', version: 'fixture',
    credits: { available: true, balance: 500, asOf: '2026-12-08T00:00:00.000Z' },
    models: { image: { models: ['nano2', 'nano-pro', 'nano2-lite', 'image4'].map(model),
      aspects: ['16:9', '9:16', '1:1', '4:3', '3:4'], defaultModel: null },
    video: { models: [video(omni, all), video('veo-lite', [4, 6, 8]), video('veo-lite-lp', [4, 6, 8])],
      aspects: ['9:16', '16:9'], tiers: [], defaultModel: null } } };
  const cap = panelCapabilities(raw);
  assert.equal(cap.ready, true);
  const asset = (id: string, kind: MediaAsset['kind'] = 'image', src = `/media/uploads/${id}.png`): MediaAsset =>
    ({ id, name: id, kind, src, durationInFrames: 1 });
  const images = poolImages([asset('first'), asset('last'), asset('offline'), asset('movie', 'video'),
    asset('remote', 'image', 'https://example.invalid/image')], new Set(['offline']));
  assert.deepEqual(images.map(a => a.id), ['first', 'last']);
  const prompt = '  keep my prompt\nexactly as entered  ';
  const project = 'p1', op = 'op1';
  let d: GenerationDraft = editDraft(initialDraft, { prompt, mode: 'broll', imageRatio: '1:1' }, cap);
  const request = () => panelRequest(d, cap, project, images);
  function render(job: PanelJob = { state: 'idle' }, actualCap = cap) {
    const never = () => { throw new Error('Rendering or editing must not submit'); };
    const c: GenerationPanelController = { draft: d, cap: actualCap, job, loading: false, images, canApprove: false,
      canSubmit: false, locked: false, checking: false, edit: p => { d = editDraft(d, p, actualCap); },
      submit: never, checkProgress: never, approve: never, refresh: never };
    return renderToStaticMarkup(<GenerationPanelView panel={c} />);
  }
  assert.equal((render().match(/role="tab"/g) ?? []).length, 4);
  for (const label of [t('文字转视频'), t('图片转视频'), t('首尾帧'), t('B 卷图片')]) assert.ok(render().includes(label));
  assert.deepEqual(request(), { route: '/generate/image', body: { model: 'gflow', projectId: project, count: 1, prompt,
    gflowModel: 'nano2', aspectRatio: '1:1' } });
  assert.ok(!render().includes('type="checkbox"'));
  d = editDraft(d, { mode: 'text' }, cap);
  assert.ok(['16:9', '9:16'].includes(d.videoRatio));
  const textBody = request()?.body;
  assert.ok(textBody && 'ratio' in textBody);
  assert.equal(textBody.ratio, d.videoRatio);
  assert.equal(render().includes('value="1:1"'), false);
  d = editDraft(d, { mode: 'broll' }, cap);
  assert.equal(d.imageRatio, '1:1');
  assert.equal(d.prompt, prompt);
  console.log('PASS: four rendered tabs; 1:1 -> valid video ratio; image ratio and verbatim prompt survive switching');

  d = editDraft(d, { mode: 'frames', initial: 'first', duration: 15 }, cap);
  assert.equal(d.duration, 15);
  assert.equal(request(), null, 'end-frame mode needs both frames');
  const revision = d.revision;
  d = editDraft({ ...d, approved: true }, { end: 'last' }, cap);
  assert.equal(d.duration, 10);
  assert.equal(d.approved, false);
  assert.equal(d.revision, revision + 1);
  assert.deepEqual(request(), { route: '/generate/video', body: { model: 'gflow', projectId: project, count: 1, prompt,
    gflowModel: omni, gflowMode: 'i2v', ratio: '9:16', durationSeconds: 10, maxCredits: 30,
    firstFramePath: images[0].src, lastFramePath: images[1].src } });
  assert.ok(render().includes(images[1].name));
  assert.deepEqual(modelChoices('frames', cap), [omni]);
  for (const name of ['veo-lite', 'veo-lite-lp']) {
    d = editDraft(d, { mode: 'imageVideo', videoModel: name }, cap);
    assert.deepEqual(durationChoices(d, cap), [4, 6, 8]);
    assert.equal(d.duration, 8);
    assert.ok(!('lastFramePath' in request()!.body));
  }
  d = editDraft(d, { imageRole: 'reference', reference: 'last' }, cap);
  const referenceBody = request()?.body;
  assert.ok(referenceBody && 'refImagePaths' in referenceBody);
  assert.deepEqual(referenceBody.refImagePaths, [images[1].src]);
  assert.ok(!('firstFramePath' in request()!.body));
  d = editDraft(d, { reference: '' }, cap);
  assert.equal(request(), null);
  d = editDraft(d, { mode: 'text' }, cap);
  for (const patch of [{ duration: 7 }, { videoRatio: '1:1' }, { videoModel: 'gone' }, { maxCredits: 0 }]) {
    assert.equal(panelRequest({ ...d, ...patch }, cap, project, images), null);
  }
  for (const patch of [{ prompt: 'new' }, { initial: '' }, { duration: 4 }, { videoModel: omni }, { videoRatio: '16:9' },
    { mode: 'broll' as const }, { maxCredits: 5 }]) {
    assert.equal(editDraft({ ...d, approved: true }, patch, cap).approved, false);
  }
  console.log('PASS: end frame clamps 15s -> 10s and clears approval; both Veo variants gate 4/6/8; media inputs exclusive');

  const expired = panelCapabilities({ ...raw, models: { ...raw.models, video: { ...raw.models.video,
    models: [video(omni, all, '2026-12-07'), video('veo-lite', [4, 6, 8])] } } }, '2026-12-07');
  assert.deepEqual(modelChoices('text', expired), ['veo-lite']);
  assert.equal(allowedMode('frames', expired), false);
  const catalogWith = (m: ReturnType<typeof video>) => ({
    ...raw, models: { ...raw.models, video: { ...raw.models.video, models: [m] } },
  });
  const omniDraft = { ...initialDraft, prompt, duration: 15 };
  for (const [name, badModel] of [
    ['durations=[5,15], maxDuration=5', { ...video(omni, [5, 15]), maxDuration: 5 }],
    ['durations=[5,15], maxDuration=16', { ...video(omni, [5, 15]), maxDuration: 16 }],
    ['non-positive duration', video(omni, [0, 5, 15])],
    ['fractional duration', video(omni, [5.5, 15])],
    ['duplicate duration', video(omni, [5, 15, 15])],
    ['retiresOn=2027-02-31', video(omni, [5, 15], '2027-02-31')],
    ['non-leap retiresOn=2027-02-29', video(omni, [5, 15], '2027-02-29')],
  ] as const) {
    const bad = panelCapabilities(catalogWith(badModel), '2026-12-07');
    const built = panelRequest(omniDraft, bad, project, images);
    assert.equal(bad.ready, false, name);
    assert.equal(built, null, name);
    console.log(`PASS: ${name} -> ready=${bad.ready}, request=${built}`);
  }
  const leap = panelCapabilities(catalogWith(video(omni, [15, 5], '2028-02-29')), '2028-02-28');
  assert.ok(leap.ready && panelRequest(omniDraft, leap, project, images), 'valid leap date; duration order is immaterial');
  for (const rawUnavailable of [null, {}, { ...raw, ready: 'true' }, { ...raw, models: { video: [] } },
    { ...raw, installed: false }, { ...raw, configured: false }, { ...raw, models: undefined }]) {
    const unavailable = panelCapabilities(rawUnavailable);
    assert.equal(unavailable.ready, false);
    assert.ok(!panelRequest(d, unavailable, project, images));
    assert.match(render({ state: 'idle' }, unavailable), /data-state="unavailable"/);
  }
  const queued = jobFromResponse(202, { status: 'queued', operationId: op, jobId: op }, op);
  assert.equal(queued.state, 'queued');
  assert.equal(jobFromResponse(202, { status: 'ok' }, op).state, 'outcomeUnknown');
  assert.equal(jobFromResponse(500, {}, op).state, 'outcomeUnknown');
  for (const body of [null, {}, { error: 'gflow.validation.unrecognized' }, { error: 'unknown', charged: 'no' }]) {
    const { state } = jobFromResponse(400, body, op);
    assert.equal(state, 'outcomeUnknown');
    console.log(`PASS: HTTP 400 ${JSON.stringify(body)} -> ${state}`);
  }
  assert.match(render(jobFromResponse(400, { error: 'gflow.validation.strictZeroSpend' }, op)), /data-state="failedBeforeSubmit"/);
  const report = (fields: object) => jobFromProgress({ reports: [{ projectId: project, operationId: op, ...fields }] }, op, project);
  for (const [exit, key] of [[28, 'uiModeUnavailable'], [36, 'flowHostMigrated']] as const) {
    const fields = { status: 'failed', code: 'gflow_failed', error: `gflow.error.${key}` };
    const outcome = report(fields); // Wire reports carry the key, not necessarily the numeric exit code.
    assert.equal(outcome.state, 'failedBeforeSubmit');
    assert.match(render(outcome), /data-state="failedBeforeSubmit"/);
    assert.equal(report({ ...fields, charged: 'maybe' }).state, 'outcomeUnknown');
    console.log(`PASS: exit ${exit} ${fields.error} -> ${outcome.state}`);
  }
  const unknown = report({ status: 'failed', code: 'gflow_failed', error: 'gflow.error.unknown' });
  assert.equal(unknown.state, 'outcomeUnknown');
  console.log(`PASS: gflow_failed + gflow.error.unknown -> ${unknown.state}`);
  assert.match(render(report({ status: 'failed', exitCode: 23 })), /data-state="outcomeUnknown"/);
  assert.match(render(report({ status: 'failed', code: 'submission_unknown' })), /data-state="outcomeUnknown"/);
  assert.match(render(report({ status: 'failed', code: 'gflow_artifact_unavailable' })), /data-state="downloadRecoverable"/);
  assert.equal(report({ status: 'running', phase: 'awaiting_provider', providerTaskId: 'media' }).state, 'downloadRecoverable');
  assert.deepEqual(report({ status: 'running', progress: 40 }), { state: 'running', operationId: op, progress: 40 });
  assert.equal(report({ status: 'succeeded', result: { path: '/media/uploads/result.png' } }).state, 'completed');
  for (const path of ['', '   ', 'garbage', '/media/uploads/', '/media/uploads/%2e%2e%2fresult.png',
    '/media/uploads/.part', '/media/uploads/a%00.png', '/media/uploads/a.png?remote=1']) {
    const outcome = report({ status: 'succeeded', result: { path } });
    assert.equal(outcome.state, 'downloadRecoverable', path);
    assert.match(render(outcome), /data-state="downloadRecoverable"/);
    console.log(`PASS: succeeded result.path=${JSON.stringify(path)} -> ${outcome.state}`);
  }
  assert.equal(report({ status: 'succeeded', projectId: 'other', result: { path: 'other' } }).state, 'outcomeUnknown');
  assert.equal(report({ status: 'succeeded' }).state, 'outcomeUnknown');
  assert.ok(modes.every(m => allowedMode(m, cap)));
  assert.equal(fetches, 0);
  console.log('PASS: UTC retirement, malformed/unavailable status, 202/progress, refusal, exit 23, recovery, foreign project; 0 network calls');
} finally { globalThis.fetch = originalFetch; }
