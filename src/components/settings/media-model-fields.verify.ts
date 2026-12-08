import assert from 'node:assert/strict';
import { SETTINGS_CATEGORIES, isModelField, selectOptionLabel, vendorConfigured } from './settingsSchema';
import type { SettingsField } from './settingsFields';
import {
  GFLOW_VENDOR_PAGE,
  gflowRouteOptionDisabled,
  isGflowReady,
  parseGflowStatus,
  resolveGflowRouteSelection,
  withoutUnreadyGflowRoutes,
} from './settingsGflowVendor';

/** Media generation models are free text with suggestions, never a locked
 *  <select>: a vendor model released after the suggestion list was written has
 *  to stay reachable from settings (issue #136). */
const MEDIA_MODEL_FIELDS = [
  'MINIMAX_IMAGE_MODEL',
  'MINIMAX_VIDEO_MODEL',
  'MINIMAX_MUSIC_MODEL',
  'ATLASCLOUD_MUSIC_MODEL',
  'ELEVENLABS_TTS_MODEL',
  'MINIMAX_TTS_MODEL',
  'SPEECHIFY_TTS_MODEL',
] as const;

const byName = new Map<string, SettingsField>();
for (const category of SETTINGS_CATEGORIES) {
  for (const group of category.groups) {
    for (const page of group.vendors) {
      for (const field of page.fields) byName.set(field.name, field);
    }
  }
}

for (const name of MEDIA_MODEL_FIELDS) {
  const field = byName.get(name);
  assert.ok(field, `${name} is missing from the settings schema`);
  assert.equal(field.kind, 'text', `${name} must stay free text so an unlisted model id can be saved`);
  assert.ok(field.options && field.options.length > 0, `${name} lost its suggested model ids`);
  // Dropping defaultLabel would take the field out of the model value channel
  // and stop echoing the model already configured on the server.
  assert.ok(field.defaultLabel, `${name} must keep its default model label`);
  assert.ok(isModelField(field), `${name} must stay on the model value channel`);
  assert.ok(field.note, `${name} must tell the user any model id is accepted`);
}

// Suggestions are model ids, not translated copy.
for (const name of MEDIA_MODEL_FIELDS) {
  for (const option of byName.get(name)?.options ?? []) {
    assert.equal(option.label, option.value, `${name} suggestion ${option.value} must not need translation`);
  }
}

// ── gflow vendor page: local CLI config is on the page and only a ready
// installed+supported status counts as configured. ──
const GFLOW_FIELDS = [
  'GFLOW_BIN_PATH', 'GFLOW_HOME_DIR', 'GFLOW_PROFILE', 'GFLOW_MAX_CREDITS',
  'GFLOW_STRICT_ZERO_SPEND', 'GFLOW_DEFAULT_IMAGE_MODEL', 'GFLOW_DEFAULT_VIDEO_MODEL',
] as const;
for (const name of GFLOW_FIELDS) {
  const field = byName.get(name);
  assert.ok(field, `${name} is missing from the settings schema`);
  assert.ok(isModelField(field), `${name} must stay on the non-secret value channel`);
}
assert.equal(byName.get('GFLOW_MAX_CREDITS')?.defaultLabel, '30', 'gflow video cap defaults to 30');
assert.equal(byName.get('GFLOW_DEFAULT_IMAGE_MODEL')?.defaultLabel, 'nano2');
assert.equal(byName.get('GFLOW_DEFAULT_VIDEO_MODEL')?.defaultLabel, 'omni-1.2-flash');
assert.equal(GFLOW_VENDOR_PAGE.connection, 'gflow');
assert.ok(GFLOW_VENDOR_PAGE.fields.every((field) => GFLOW_FIELDS.includes(field.name as typeof GFLOW_FIELDS[number])));

const baseStatus = {
  installed: false, supported: false, configured: false, ready: false, path: null, version: null,
};
const notReady = parseGflowStatus({ ...baseStatus, installed: true, supported: true, configured: true });
assert.ok(notReady);
assert.equal(isGflowReady(notReady), false, 'not-ready status disables gflow');
assert.equal(vendorConfigured({ keys: {}, caps: {}, models: {} }, GFLOW_VENDOR_PAGE, null, null, null, null, notReady), false);
const validModels = {
  image: {
    models: [{ name: 'nano2', aliases: ['nano2'], label: 'Nano Banana 2', isDefault: true }],
    aspects: ['9:16', '16:9'],
    defaultModel: 'nano2',
  },
  video: {
    models: [{
      name: 'omni-1.2-flash', aliases: ['omni-1.2-flash'], isDefault: true,
      durations: [3, 15], maxDuration: 15, retiresOn: null,
    }],
    aspects: ['9:16', '16:9'],
    tiers: ['fast', 'quality'],
    defaultModel: 'omni-1.2-flash',
  },
};
const readyPayload = {
  ...baseStatus, installed: true, supported: true, configured: true, ready: true,
  path: 'C:\\Tools\\gflow.exe', version: '0.115.0',
  models: validModels, credits: { available: true, balance: 100, asOf: '2026-12-08T00:00:00Z' },
};
const ready = parseGflowStatus(readyPayload);
assert.ok(ready);
assert.equal(isGflowReady(ready), true, 'installed+supported+ready configures gflow');
assert.equal(vendorConfigured({ keys: {}, caps: {}, models: {} }, GFLOW_VENDOR_PAGE, null, null, null, null, ready), true);
assert.equal(parseGflowStatus(null), null, 'an absent status endpoint fails closed');

// Strict payload validation: a mistyped field makes the whole status unavailable;
// no partial/coerced shape may ever appear ready.
const malformedReady = parseGflowStatus({
  installed: true, supported: true, ready: true, configured: false, path: 42, version: [],
});
assert.equal(malformedReady, null, 'malformed path/version never appears ready');
assert.equal(isGflowReady(malformedReady), false, 'malformed status is not ready');

// Exact re-verification payload: malformed entries inside correctly shaped
// model-family arrays must not leave the page ready.
const nestedMalformed = {
  installed: true, supported: true, configured: true, ready: true,
  path: 'gflow.exe', version: '0.115.0',
  models: {
    image: { models: [42], aspects: [false], defaultModel: null },
    video: { models: [null], aspects: [{}], defaultModel: null, tiers: [7] },
  },
};
assert.equal(parseGflowStatus(nestedMalformed), null, 'exact malformed nested model payload is unavailable');
assert.equal(isGflowReady(parseGflowStatus(nestedMalformed)), false, 'exact malformed nested payload is not ready');
for (const payload of [
  { ...baseStatus, installed: 'true' },
  { ...baseStatus, supported: 1 },
  { ...baseStatus, ready: 'yes' },
  { ...baseStatus, configured: 'false' },
  { ...baseStatus, installed: true, supported: true, ready: true, path: undefined, version: '0.115.0' },
  { ...baseStatus, installed: true, supported: true, ready: true, path: 'C:\\gflow.exe', version: [] },
  { ...baseStatus, error: 42 },
  { ...baseStatus, models: 42 },
  { ...baseStatus, models: [42] },
  { ...baseStatus, models: { image: {}, video: {} } },
  { ...baseStatus, models: { ...validModels, image: { ...validModels.image, models: [{ name: 'x', aliases: [] }] } } },
  { ...baseStatus, models: { ...validModels, image: { ...validModels.image, aspects: [''] } } },
  { ...baseStatus, models: { ...validModels, image: { ...validModels.image, defaultModel: 42 } } },
  { ...baseStatus, models: { ...validModels, video: { ...validModels.video, tiers: [7] } } },
  { ...baseStatus, models: { ...validModels, video: { ...validModels.video, models: [{ ...validModels.video.models[0], durations: [0] }] } } },
  { ...baseStatus, credits: [] },
  { ...baseStatus, credits: { available: 'yes' } },
  { ...baseStatus, credits: { available: true, balance: '100' } },
  { ...baseStatus, credits: { available: true, balance: Number.POSITIVE_INFINITY } },
  { ...baseStatus, credits: { available: true, balance: 100, asOf: {} } },
  { ...baseStatus, credits: { available: false, balance: 0, reason: 'unavailable' } },
]) assert.equal(parseGflowStatus(payload), null, 'any mistyped status field fails closed');
assert.equal(parseGflowStatus({ ...baseStatus, installed: true, supported: true, ready: true, path: '', version: '0.115.0' })?.path,
  null, 'blank status paths are normalized to null');
assert.equal(isGflowReady(parseGflowStatus({ ...baseStatus, installed: true, supported: true, ready: true, path: null, version: '0.115.0' })),
  false, 'ready without a path is not usable');
assert.equal(
  isGflowReady(parseGflowStatus({
    ...readyPayload,
    models: { ...validModels, image: { ...validModels.image, defaultModel: validModels.image.models[0] } },
  })),
  true,
  'the live server may emit a validated model object for defaultModel',
);

const gflowRoute = { value: 'gflow', label: 'gflow · Flow' } as const;
const gflowField = { name: 'PREFERRED_IMAGE_VENDOR', label: '默认厂商', kind: 'select' as const };
const gflowVideoField = { name: 'PREFERRED_VIDEO_VENDOR', label: '默认厂商', kind: 'select' as const };
assert.equal(selectOptionLabel(null, gflowField, gflowRoute, ready), 'gflow · Flow');
assert.match(selectOptionLabel(null, gflowField, gflowRoute, null), /未配置/);

// Not-ready gflow is rendered disabled and a selection attempt keeps the old value.
assert.equal(gflowRouteOptionDisabled(gflowField.name, 'gflow', notReady), true, 'image gflow option is disabled');
assert.equal(gflowRouteOptionDisabled(gflowVideoField.name, 'gflow', notReady), true, 'video gflow option is disabled');
assert.equal(gflowRouteOptionDisabled(gflowField.name, 'gflow', ready), false, 'ready gflow option stays selectable');
assert.equal(gflowRouteOptionDisabled(gflowField.name, 'fal', notReady), false, 'other vendor options stay enabled');
assert.equal(gflowRouteOptionDisabled('GFLOW_DEFAULT_IMAGE_MODEL', 'gflow', notReady), false, 'non-route fields are untouched');
let selectedVendor = 'fal';
const blockedSelection = resolveGflowRouteSelection(gflowField.name, 'gflow', notReady);
if (blockedSelection !== null) selectedVendor = blockedSelection;
assert.equal(selectedVendor, 'fal', 'selecting not-ready gflow does not change the value');
assert.equal(resolveGflowRouteSelection(gflowField.name, 'gflow', ready), 'gflow', 'ready gflow is selectable');
assert.equal(resolveGflowRouteSelection(gflowField.name, 'fal', notReady), 'fal', 'other vendors remain selectable');

// A staged gflow choice is removed when readiness turns false, so Save cannot
// persist a route the UI now disables; other staged edits survive.
const staged = {
  PREFERRED_IMAGE_VENDOR: 'gflow', PREFERRED_VIDEO_VENDOR: 'gflow', GFLOW_MAX_CREDITS: '40',
};
assert.deepEqual(withoutUnreadyGflowRoutes(staged, notReady), { GFLOW_MAX_CREDITS: '40' });
assert.equal(staged.PREFERRED_IMAGE_VENDOR, 'gflow', 'the staged cleanup does not mutate the input');
assert.deepEqual(withoutUnreadyGflowRoutes(staged, ready), staged, 'ready gflow staging is preserved');

console.log(`mediaModelFields.check: ok (${MEDIA_MODEL_FIELDS.length} media model fields are configurable; gflow ready: ${isGflowReady(ready)})`);
